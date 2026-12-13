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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST'].includes(req.method))
    return res.status(405).json({ error: 'GET or POST only' });

  if (req.headers['x-api-key'] !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  // ── Legacy GET ?file_key=… (b2_cloud lookup) ─────────────────────────
  // Kept for backward compatibility with existing clients.
  // If both file_key and sql are supplied, file_key wins.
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
