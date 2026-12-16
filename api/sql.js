import { createClient } from '@libsql/client';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const ALLOWED_VERBS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'ALTER', 'CREATE', 'DROP'];

function validateSQL(sql, methods = ALLOWED_VERBS) {
  if (typeof sql !== 'string' || !sql.trim()) return 'sql required';
  const t = sql.trim();
  if (t.split(';').filter(s => s.trim()).length > 1) return 'one statement only';

  const verb = (t.match(/^\s*([A-Za-z]+)\b/) || [])[1]?.toUpperCase();
  if (!verb || !methods.includes(verb))
    return 'only ' + methods.join(' / ') + ' allowed';

  return null;
}

function parseParams(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { throw new Error('invalid params JSON: ' + e.message); }
    if (!Array.isArray(parsed)) throw new Error('params must be a JSON array');
    return parsed;
  }
  throw new Error('params must be an array or JSON-encoded array');
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('db timeout after ' + ms + 'ms')), ms)
    ),
  ]);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST'].includes(req.method))
    return res.status(405).json({ error: 'GET or POST only' });

  if (req.headers['x-api-key'] !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  // ── Health check (GET /api/sql?health) ───────────────────────────────
  if (req.method === 'GET' && req.query && req.query.health !== undefined) {
    const started = Date.now();
    try {
      const result = await withTimeout(
        db.execute('SELECT COUNT(*) AS n FROM "b2_cloud"'),
        4000
      );
      const rows = result.rows || [];
      const rowCount = rows.length && rows[0].n != null ? Number(rows[0].n) : null;
      return res.status(200).json({
        ok: true,
        db: 'connected',
        table: 'b2_cloud',
        rowCount,
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(503).json({
        ok: false,
        db: 'unreachable',
        error: err.message || String(err),
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // ── Legacy GET ?file_key=… (b2_cloud lookup) ─────────────────────────
  if (req.method === 'GET' && typeof req.query?.file_key === 'string'
      && req.query.file_key.trim() && !req.query?.sql) {
    const fileKey = req.query.file_key.trim();
    try {
      const result = await db.execute({
        sql: `SELECT "file_key", "video_url", "image_url", "file_size", "status", "created_at"
              FROM "b2_cloud"
              WHERE "file_key" = ?
              LIMIT 1`,
        args: [fileKey],
      });
      if (!result.rows.length)
        return res.status(404).json({ error: 'file_key not found in b2_cloud' });
      return res.status(200).json({ row: result.rows[0] });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── Generic query path (GET SELECT, POST any verb) ───────────────────
  let sql, params, err;

  try {
    if (req.method === 'GET') {
      sql    = typeof req.query?.sql === 'string' ? req.query.sql : '';
      params = parseParams(req.query?.params);
      err    = validateSQL(sql, ['SELECT']);
    } else {
      const body = req.body ?? {};
      sql    = body.sql;
      params = parseParams(body.params);
      err    = validateSQL(sql, ALLOWED_VERBS);
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  if (err) return res.status(400).json({ error: err });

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
