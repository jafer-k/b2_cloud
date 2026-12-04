import { createClient } from '@libsql/client';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const AUDIT_TABLES  = ['cdnExpiryVideo', 'cdnExpiryImage'];
const SOURCE_TABLES = ['b2_cloud'];

function validateSQL(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return 'sql required';

  const t = sql.trim();
  if (t.split(';').filter(s => s.trim()).length > 1) return 'one statement only';

  const verb = t.toUpperCase().split(/\s+/)[0];
  const verbs = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
  if (!verbs.includes(verb)) return 'only ' + verbs.join(' / ');

  // Collect table references. FROM / INTO / JOIN always precede a table name.
  // UPDATE <table> is verb-initial only (ON CONFLICT DO UPDATE SET … must not match).
  const tableRefs = [];
  for (const m of t.matchAll(/\b(?:FROM|INTO|JOIN)\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
    tableRefs.push(m[1]);
  }
  if (verb === 'UPDATE') {
    const m = /^UPDATE\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(t);
    if (m) tableRefs.push(m[1]);
  }
  if (!tableRefs.length) return 'no table reference found';

  // SELECT may read b2_cloud + audit tables.
  // INSERT / UPDATE / DELETE may only touch audit tables.
  const allowed = verb === 'SELECT'
    ? [...AUDIT_TABLES, ...SOURCE_TABLES]
    : AUDIT_TABLES;
  for (const table of tableRefs) {
    if (!allowed.includes(table)) {
      return `audit endpoint: ${verb} not permitted on "${table}"`;
    }
  }

  if (verb === 'DELETE' && !/\bWHERE\b/i.test(t)) {
    return 'DELETE requires a WHERE clause';
  }

  return null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  if (req.headers['x-api-key'] !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const { sql, params } = req.body ?? {};
  const err = validateSQL(sql);
  if (err) return res.status(400).json({ error: err });
  if (!Array.isArray(params)) {
    return res.status(400).json({ error: 'params must be an array' });
  }

  try {
    const result = await db.execute({ sql: sql.trim(), args: params });
    return res.status(200).json({
      changes:         result.rowsAffected ?? 0,
      lastInsertRowid: result.lastInsertRowid != null
                         ? String(result.lastInsertRowid) : null,
      rows:            result.rows    ?? [],
      columns:         result.columns ?? [],
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
