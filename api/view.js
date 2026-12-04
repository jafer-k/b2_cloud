// api/views.js
//
// SELECT-only mirror of api/sql.js.
//
// GET  /api/views?view=videoKeys[&file_key=..][&user_id=..]
// POST /api/views  { "sql": "SELECT ... FROM videoKeys WHERE ...", "params": [] }
//
// Auth: x-api-key must equal process.env.API_KEY (same as sql.js).
//
// POST SQL must be a single SELECT and may only reference the whitelisted
// views below — raw access to b2_cloud / cdnExpiry* is rejected.

import { createClient } from '@libsql/client';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// ---------------------------------------------------------------------------
// Whitelist of views and the columns each one exposes (used for safe filtering)
// ---------------------------------------------------------------------------

const VIEWS = {
  // b2_cloud column surface (all 17 columns — SELECT * views)
  all_failed: [
    'id','user_id','file_key','WhoCanView','likes','date_posted',
    'video_cdn','image_cdn','b2_bucket','video_url','image_url',
    'file_size','status','created_at','image_blob_pathname',
    'image_blob_url','video_key','image_key',
  ],
  failed_for_b2: [
    'id','user_id','file_key','WhoCanView','likes','date_posted',
    'video_cdn','image_cdn','b2_bucket','video_url','image_url',
    'file_size','status','created_at','image_blob_pathname',
    'image_blob_url','video_key','image_key',
  ],

  // explicitly-projected views
  download_links_view: [
    'file_key','user_id','video_url','image_url','file_size',
    'created_at','likes','date_posted','b2_bucket',
  ],
  tiktok_posts_summary: [
    'date_posted','likes','image_cdn','video_cdn','status',
    'image_blob_pathname','image_blob_url',
  ],

  // key inventories (post-expiry-filtered)
  imageKeys: ['file_key','user_id','image_cdn','image_key','image_url'],
  videoKeys: ['file_key','user_id','video_cdn','video_key','video_url'],

  // uploaded = has a key
  uploadedImages: ['file_key','user_id','image_key','image_url'],
  uploadedVideos: ['file_key','user_id','video_key','video_url'],

  // unUploaded = key is NULL
  unUploadedImages: ['file_key','user_id','image_cdn'],
  unUploadedVideos: ['file_key','user_id','video_cdn'],

  // signed = has a URL
  signedImages: ['file_key','user_id','image_key','image_url'],
  signedVideos: ['file_key','user_id','video_key','video_url'],

  // unSigned = has a key but no URL yet
  unSignedImages: ['file_key','user_id','image_key','image_url'],
  unSignedVideos: ['file_key','user_id','video_key','video_url'],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildSelect(view, filters) {
  const cols  = VIEWS[view];
  const where = [];
  const args  = [];

  for (const [k, v] of Object.entries(filters)) {
    if (!cols.includes(k)) continue;      // silently ignore unknown columns
    if (v === undefined || v === null) continue;
    where.push(`"${k}" = ?`);
    args.push(v);
  }

  let sql = `SELECT * FROM "${view}"`;
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  return { sql, args };
}

function validateSelectSQL(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return 'sql required';
  const t = sql.trim();
  if (t.split(';').filter(s => s.trim()).length > 1) return 'one statement only';
  if (!/^SELECT\b/i.test(t)) return 'only SELECT allowed';

  // Reject direct access to base tables — force everything through views.
  if (/\b(b2_cloud|cdnExpiryVideo|cdnExpiryImage)\b/i.test(t))
    return 'raw tables not allowed — query a view instead';

  // Must reference at least one whitelisted view.
  const refsView = Object.keys(VIEWS).some(v =>
    new RegExp(`\\b${v}\\b`, 'i').test(t)
  );
  if (!refsView) return 'must reference one of the allowed views';
  return null;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export default async function handler(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST'].includes(req.method))
    return res.status(405).json({ error: 'GET or POST only' });

  // Auth
  if (req.headers['x-api-key'] !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  // ---------------- GET: declarative view access ----------------
  if (req.method === 'GET') {
    const view = typeof req.query?.view === 'string'
      ? req.query.view.trim()
      : '';
    if (!view) return res.status(400).json({ error: 'view required' });
    if (!VIEWS[view]) return res.status(400).json({ error: `unknown view: ${view}` });

    // Pull filters from query params — only whitelisted columns matter.
    const filters = {};
    for (const col of VIEWS[view]) {
      if (typeof req.query[col] === 'string') filters[col] = req.query[col];
    }

    const { sql, args } = buildSelect(view, filters);

    try {
      const result = await db.execute({ sql, args });
      return res.status(200).json({
        changes:         0,
        lastInsertRowid: null,
        rows:            result.rows    ?? [],
        columns:         result.columns ?? [],
      });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ---------------- POST: guarded SELECT escape hatch ----------------
  const { sql, params } = req.body ?? {};
  const err = validateSelectSQL(sql);
  if (err) return res.status(400).json({ error: err });
  if (!Array.isArray(params))
    return res.status(400).json({ error: 'params must be an array' });

  try {
    const result = await db.execute({ sql: sql.trim(), args: params });
    return res.status(200).json({
      changes:         0,
      lastInsertRowid: null,
      rows:            result.rows    ?? [],
      columns:         result.columns ?? [],
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
