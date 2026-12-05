// api/drizzle.js
import { createClient } from '@libsql/client';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// ─── configuration ──────────────────────────────────────────────────────────
const READ_ACTIONS  = new Set(['tables', 'views', 'columns', 'indexes', 'schema', 'rows', 'ddl']);
const QUERY_ACTION  = 'query';
const ALLOW_WRITES  = process.env.DRIZZLE_ALLOW_WRITES === '1';
const DEFAULT_LIMIT = 1000;
const MAX_LIMIT     = 5000;
const BROWSE_TIMEOUT_MS = 4000;
const QUERY_TIMEOUT_MS  = 8000;

// ─── helpers ────────────────────────────────────────────────────────────────
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('db timeout after ' + ms + 'ms')), ms)
    ),
  ]);
}

function dbQuery(sql, args = [], timeoutMs = BROWSE_TIMEOUT_MS) {
  return withTimeout(db.execute({ sql, args }), timeoutMs);
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** Split a SQL string into statements, respecting quotes and comments. */
function splitStatements(sql) {
  const stmts = [];
  let current = '';
  let inSingle = false, inDouble = false, inBacktick = false, inBracket = false;
  let inLineComment = false, inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], next = sql[i + 1];
    if (inLineComment)  { if (ch === '\n') { inLineComment = false; current += ch; } continue; }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
    if (inSingle)   { current += ch; if (ch === "'" && next === "'") { current += next; i++; } else if (ch === "'") inSingle = false;   continue; }
    if (inDouble)   { current += ch; if (ch === '"' && next === '"') { current += next; i++; } else if (ch === '"') inDouble = false;   continue; }
    if (inBacktick) { current += ch; if (ch === '`') inBacktick = false; continue; }
    if (inBracket)  { current += ch; if (ch === ']') inBracket = false;  continue; }

    if (ch === '-' && next === '-') { inLineComment  = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'")  { inSingle   = true; current += ch; continue; }
    if (ch === '"')  { inDouble   = true; current += ch; continue; }
    if (ch === '`')  { inBacktick = true; current += ch; continue; }
    if (ch === '[')  { inBracket  = true; current += ch; continue; }
    if (ch === ';')  { if (current.trim()) stmts.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) stmts.push(current.trim());
  return stmts;
}

/** Read-only by default; writes gated behind DRIZZLE_ALLOW_WRITES. */
function validateQuery(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return 'sql required';

  const stmts = splitStatements(sql);
  if (stmts.length === 0) return 'sql required';
  if (stmts.length > 1)   return 'one statement only';

  const upper = stmts[0].toUpperCase();
  const verb  = upper.split(/\s+/)[0];

  const ALWAYS_BLOCKED = ['ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'REINDEX', 'ANALYZE'];
  if (ALWAYS_BLOCKED.includes(verb)) return `${verb} is not allowed`;

  const READS = ['SELECT', 'WITH', 'EXPLAIN'];
  if (READS.includes(verb)) return null;

  const WRITES = ['INSERT', 'UPDATE', 'DELETE'];
  if (WRITES.includes(verb)) {
    if (!ALLOW_WRITES) return `${verb} disabled on this endpoint (set DRIZZLE_ALLOW_WRITES=1 to enable)`;
    return null;
  }

  return `statement type not allowed: ${verb}`;
}

// ─── data access ────────────────────────────────────────────────────────────
async function listObjects(type) {
  const result = await dbQuery(
    `SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    [type],
  );
  return result.rows.map(r => r.name);
}

async function objectRowCount(name) {
  try {
    const result = await dbQuery(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`);
    const n = result.rows[0]?.n;
    return n != null ? Number(n) : null;
  } catch {
    return null;
  }
}

async function validateObjectName(name, kinds) {
  if (typeof name !== 'string' || !name) return null;
  const placeholders = kinds.map(() => '?').join(',');
  const result = await dbQuery(
    `SELECT name, type FROM sqlite_master WHERE type IN (${placeholders}) AND name = ?`,
    [...kinds, name],
  );
  if (!result.rows.length) return null;
  return { name: result.rows[0].name, type: result.rows[0].type };
}

async function getColumns(name) {
  const result = await dbQuery(
    `SELECT cid, name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)`,
    [name],
  );
  return result.rows.map(r => ({
    cid:     Number(r.cid),
    name:    r.name,
    type:    r.type || '',
    notnull: Number(r.notnull) === 1,
    default: r.dflt_value,
    pk:      Number(r.pk) > 0,
  }));
}

async function getIndexes(name) {
  const list = await dbQuery(
    `SELECT name, "unique", origin, partial FROM pragma_index_list(?)`,
    [name],
  );
  const out = [];
  for (const row of list.rows) {
    const cols = await dbQuery(
      `SELECT seqno, cid, name FROM pragma_index_info(?) ORDER BY seqno`,
      [row.name],
    );
    out.push({
      name:    row.name,
      unique:  Number(row.unique) === 1,
      origin:  row.origin || null,
      partial: Number(row.partial) === 1,
      columns: cols.rows.map(c => c.name).filter(Boolean),
    });
  }
  return out;
}

async function getForeignKeys(name) {
  const result = await dbQuery(
    `SELECT id, seq, "table", "from", "to", on_update, on_delete, match
     FROM pragma_foreign_key_list(?) ORDER BY id, seq`,
    [name],
  );
  return result.rows.map(r => ({
    id:       Number(r.id),
    seq:      Number(r.seq),
    table:    r.table,
    from:     r.from,
    to:       r.to,
    onUpdate: r.on_update,
    onDelete: r.on_delete,
    match:    r.match,
  }));
}

async function getDDL(name) {
  const result = await dbQuery(`SELECT sql FROM sqlite_master WHERE name = ?`, [name]);
  return result.rows[0]?.sql || null;
}

async function getRows(name, limit, offset) {
  const safeLimit  = Math.max(1, Math.min(Number(limit) || DEFAULT_LIMIT, MAX_LIMIT));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const result = await dbQuery(
    `SELECT * FROM ${quoteIdent(name)} LIMIT ${safeLimit} OFFSET ${safeOffset}`,
  );
  return {
    rows:    result.rows,
    columns: result.columns,
    limit:   safeLimit,
    offset:  safeOffset,
  };
}

// ─── handler ────────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST'].includes(req.method))
    return res.status(405).json({ error: 'GET or POST only' });

  if (req.headers['x-api-key'] !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  // ── Extract request fields (GET query string or POST JSON body) ───────────
  let action, name, limit, offset, counts, sql, params;

  if (req.method === 'GET') {
    action = String(req.query?.action || 'tables').toLowerCase();
    name   = typeof req.query?.name === 'string' ? req.query.name : undefined;
    limit  = req.query?.limit;
    offset = req.query?.offset;
    counts = req.query?.counts;
    if (!READ_ACTIONS.has(action)) {
      return res.status(400).json({ error: `unknown action: ${action}` });
    }
  } else {
    const body = req.body ?? {};
    action = String(body.action || '').toLowerCase();
    name   = typeof body.name === 'string' ? body.name : undefined;
    limit  = body.limit;
    offset = body.offset;
    counts = body.counts;
    sql    = body.sql;
    params = body.params;
    if (!READ_ACTIONS.has(action) && action !== QUERY_ACTION) {
      return res.status(400).json({ error: `unknown action: ${action}` });
    }
  }

  try {
    // ── tables ────────────────────────────────────────────────────────────
    if (action === 'tables') {
      const names = await listObjects('table');
      const withCounts = String(counts ?? '1') !== '0';
      const tables = await Promise.all(names.map(async n => ({
        name:     n,
        rowCount: withCounts ? await objectRowCount(n) : null,
      })));
      return res.status(200).json({ tables });
    }

    // ── views ─────────────────────────────────────────────────────────────
    if (action === 'views') {
      const names = await listObjects('view');
      const withCounts = String(counts ?? '1') !== '0';
      const views = await Promise.all(names.map(async n => ({
        name:     n,
        rowCount: withCounts ? await objectRowCount(n) : null,
      })));
      return res.status(200).json({ views });
    }

    // ── columns ───────────────────────────────────────────────────────────
    if (action === 'columns') {
      const obj = await validateObjectName(name, ['table', 'view']);
      if (!obj) return res.status(404).json({ error: `not found: ${name}` });
      const columns = await getColumns(obj.name);
      return res.status(200).json({ name: obj.name, type: obj.type, columns });
    }

    // ── indexes ───────────────────────────────────────────────────────────
    if (action === 'indexes') {
      const obj = await validateObjectName(name, ['table']);
      if (!obj) return res.status(404).json({ error: `not found: ${name}` });
      const indexes = await getIndexes(obj.name);
      return res.status(200).json({ name: obj.name, indexes });
    }

    // ── schema ────────────────────────────────────────────────────────────
    if (action === 'schema') {
      const obj = await validateObjectName(name, ['table', 'view']);
      if (!obj) return res.status(404).json({ error: `not found: ${name}` });
      const isTable = obj.type === 'table';
      const [columns, indexes, foreignKeys, ddl] = await Promise.all([
        getColumns(obj.name),
        isTable ? getIndexes(obj.name) : Promise.resolve([]),
        isTable ? getForeignKeys(obj.name) : Promise.resolve([]),
        getDDL(obj.name),
      ]);
      return res.status(200).json({
        name: obj.name, type: obj.type, columns, indexes, foreignKeys, ddl,
      });
    }

    // ── rows ──────────────────────────────────────────────────────────────
    if (action === 'rows') {
      const obj = await validateObjectName(name, ['table', 'view']);
      if (!obj) return res.status(404).json({ error: `not found: ${name}` });
      const data = await getRows(obj.name, limit, offset);
      return res.status(200).json({ name: obj.name, type: obj.type, ...data });
    }

    // ── ddl ───────────────────────────────────────────────────────────────
    if (action === 'ddl') {
      const result = await dbQuery(
        `SELECT type, name, sql FROM sqlite_master
         WHERE type IN ('table', 'view', 'index')
           AND name NOT LIKE 'sqlite_%'
           AND sql IS NOT NULL
         ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'view' THEN 3 END, name`,
      );
      return res.status(200).json({
        tables:  result.rows.filter(r => r.type === 'table').map(r => ({ name: r.name, sql: r.sql })),
        indexes: result.rows.filter(r => r.type === 'index').map(r => ({ name: r.name, sql: r.sql })),
        views:   result.rows.filter(r => r.type === 'view').map(r => ({ name: r.name, sql: r.sql })),
      });
    }

    // ── query (POST only) ─────────────────────────────────────────────────
    if (action === QUERY_ACTION) {
      if (req.method !== 'POST')
        return res.status(405).json({ error: 'query action requires POST' });

      const err = validateQuery(sql);
      if (err) return res.status(400).json({ error: err });
      if (params != null && !Array.isArray(params))
        return res.status(400).json({ error: 'params must be an array' });

      const result = await dbQuery(sql.trim(), params || [], QUERY_TIMEOUT_MS);
      return res.status(200).json({
        rows:            result.rows    ?? [],
        columns:         result.columns ?? [],
        rowsAffected:    result.rowsAffected ?? 0,
        lastInsertRowid: result.lastInsertRowid != null
                           ? String(result.lastInsertRowid) : null,
      });
    }

    return res.status(400).json({ error: `unknown action: ${action}` });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
}
