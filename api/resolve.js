// api/resolve.js
import { createClient } from '@libsql/client';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/* ---------- env ---------- */
const REQUIRED_ALWAYS = ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN'];
const REQUIRED_FALLBACK = ['B2_ENDPOINT', 'B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET_NAME'];

const MISSING_ALWAYS = REQUIRED_ALWAYS.filter(k => !process.env[k]);

// Parse BUCKETS once at module load. Bad JSON is surfaced on the first
// request that actually needs it — the fallback path may still work.
let BUCKETS = null;
let BUCKETS_ERROR = null;
if (process.env.BUCKETS) {
  try {
    const p = JSON.parse(process.env.BUCKETS);
    if (p && typeof p === 'object' && !Array.isArray(p)) BUCKETS = p;
    else BUCKETS_ERROR = 'BUCKETS must be a JSON object keyed by bucket name';
  } catch (e) {
    BUCKETS_ERROR = 'BUCKETS is not valid JSON: ' + e.message;
  }
}

const DB_READY = MISSING_ALWAYS.length === 0;
const db = DB_READY ? createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
}) : null;

const SIGNED_TTL = 7 * 24 * 60 * 60;
const CACHE_TTL  = 3600;

/* ---------- per-type contract ---------- */
// bucketColumn is the DB column where uploadMedia recorded the B2 bucket
// name for this object. It may be NULL for legacy rows uploaded before the
// column existed — in which case we fall through to fallback env vars.
const TYPE_CONFIG = {
  video: {
    table:        'b2_cloud',
    idColumn:     'file_key',
    keyColumn:    'video_key',
    bucketColumn: 'b2_bucket_video',
    paramName:    'file_key',
    idField:      'file_key',
  },
  image: {
    table:        'b2_cloud',
    idColumn:     'file_key',
    keyColumn:    'image_key',
    bucketColumn: 'b2_bucket_image',
    paramName:    'file_key',
    idField:      'file_key',
  },
  profile: {
    table:        'profiles',
    idColumn:     'user_id',
    keyColumn:    'photo_key',
    bucketColumn: 'b2_bucket_photo',
    paramName:    'user_id',
    idField:      'user_id',
  },
};

/* ---------- bucket config resolution + S3 client cache ---------- */
const s3Cache = new Map(); // clientKey → S3Client

function normalize(cfg, label, bucketNameOverride) {
  const bucketName = bucketNameOverride || cfg.B2_BUCKET_NAME;
  if (!bucketName) throw new Error('bucket "' + label + '" has no B2_BUCKET_NAME');
  if (!cfg.B2_ENDPOINT) throw new Error('bucket "' + label + '" has no B2_ENDPOINT');
  if (!cfg.B2_KEY_ID)   throw new Error('bucket "' + label + '" has no B2_KEY_ID');
  if (!cfg.B2_APP_KEY)  throw new Error('bucket "' + label + '" has no B2_APP_KEY');
  return {
    label,
    bucketName,
    endpoint: cfg.B2_ENDPOINT,
    region:   cfg.B2_REGION || process.env.B2_REGION || 'us-east-005',
    keyId:    cfg.B2_KEY_ID,
    appKey:   cfg.B2_APP_KEY,
  };
}

/**
 * Resolve which bucket config to sign with.
 *
 * Priority:
 *   1. DB-stored bucket name (from the row's b2_bucket_* column)
 *      — this is where the object actually lives
 *   2. Client-provided `bucket` query param (BUCKETS label)
 *   3. Top-level fallback env vars (B2_ENDPOINT / B2_KEY_ID / etc.)
 *
 * When the DB has a bucket name but BUCKETS doesn't list it, we fall back
 * to the top-level credentials IF they exist. This covers the common B2
 * setup where one application key grants access to multiple buckets.
 */
function resolveBucketConfig(dbBucketName, queryBucketLabel) {
  // ── 1. DB says the object lives in a specific bucket ──────────────
  if (dbBucketName) {
    // 1a. BUCKETS[label] where label === dbBucketName
    if (BUCKETS && BUCKETS[dbBucketName]) {
      return normalize(BUCKETS[dbBucketName], dbBucketName);
    }
    // 1b. Deep search for cfg.B2_BUCKET_NAME === dbBucketName
    if (BUCKETS) {
      for (const [label, cfg] of Object.entries(BUCKETS)) {
        if (cfg && cfg.B2_BUCKET_NAME === dbBucketName) {
          return normalize(cfg, label);
        }
      }
    }
    // 1c. Top-level env matches this exact bucket name
    if (process.env.B2_BUCKET_NAME === dbBucketName && process.env.B2_KEY_ID) {
      return normalize(process.env, '__default__');
    }
    // 1d. Top-level credentials exist but bucket name differs —
    //     assume shared credentials cover multiple buckets
    if (process.env.B2_KEY_ID && process.env.B2_APP_KEY && process.env.B2_ENDPOINT) {
      return normalize(process.env, '__default__', dbBucketName);
    }
    throw new Error(
      'bucket "' + dbBucketName + '" recorded in DB is not present in ' +
      'BUCKETS and no fallback B2_* env vars are configured' +
      (BUCKETS_ERROR ? ' (' + BUCKETS_ERROR + ')' : '')
    );
  }

  // ── 2. DB had no bucket (legacy row) — try client hint ────────────
  if (queryBucketLabel) {
    if (BUCKETS && BUCKETS[queryBucketLabel]) {
      return normalize(BUCKETS[queryBucketLabel], queryBucketLabel);
    }
    throw new Error(
      'bucket "' + queryBucketLabel + '" requested but not present in BUCKETS' +
      (BUCKETS_ERROR ? ' (' + BUCKETS_ERROR + ')' : '')
    );
  }

  // ── 3. Pure fallback ─────────────────────────────────────────────
  const missing = REQUIRED_FALLBACK.filter(k => !process.env[k]);
  if (missing.length) {
    throw new Error(
      'row has no bucket recorded and top-level ' + missing.join(', ') +
      ' not set. Pass "bucket" query param or backfill the b2_bucket_* column.'
    );
  }
  return normalize(process.env, '__default__');
}

function getS3Client(cfg) {
  // Cache by credentials identity — same endpoint + region + keyId means
  // the same client works regardless of which bucket it signs for.
  const key = cfg.endpoint + '|' + cfg.region + '|' + cfg.keyId;
  if (s3Cache.has(key)) return s3Cache.get(key);
  const client = new S3Client({
    endpoint: cfg.endpoint,
    region:   cfg.region,
    credentials: {
      accessKeyId:     cfg.keyId,
      secretAccessKey: cfg.appKey,
    },
    forcePathStyle: true,
  });
  s3Cache.set(key, client);
  return client;
}

/* ---------- DB lookup ---------- */
async function lookupRow(cfg, rawId) {
  // Primary: select the key AND the bucket column together.
  try {
    const q = await db.execute({
      sql:
        'SELECT "' + cfg.keyColumn + '" AS k, "' + cfg.bucketColumn + '" AS b ' +
        'FROM "' + cfg.table + '" WHERE "' + cfg.idColumn + '" = ? LIMIT 1',
      args: [rawId],
    });
    if (q.rows.length === 0) return { found: false };
    return {
      found:      true,
      key:        q.rows[0].k,
      bucketName: q.rows[0].b || null,
    };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    // Schema may predate the bucket column — retry without it.
    if (/no such column|unknown column|column .* does not exist/i.test(msg)) {
      console.warn(
        '[resolve] bucket column "' + cfg.bucketColumn + '" missing in "' +
        cfg.table + '" — signing with fallback bucket. Run the ALTER to add it.'
      );
      const q = await db.execute({
        sql:
          'SELECT "' + cfg.keyColumn + '" AS k ' +
          'FROM "' + cfg.table + '" WHERE "' + cfg.idColumn + '" = ? LIMIT 1',
        args: [rawId],
      });
      if (q.rows.length === 0) return { found: false };
      return { found: true, key: q.rows[0].k, bucketName: null };
    }
    throw new Error('db lookup failed: ' + msg);
  }
}

/* ---------- handler ---------- */
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET')     return res.status(405).json({ error: 'GET only' });

  if (MISSING_ALWAYS.length > 0) {
    return res.status(500).json({
      error: 'missing env vars: ' + MISSING_ALWAYS.join(', '),
    });
  }

  // ── parse query ───────────────────────────────────────────────────
  const type = typeof req.query?.type === 'string'
    ? req.query.type.trim().toLowerCase()
    : '';

  if (!type) {
    return res.status(400).json({ error: 'type required (video | image | profile)' });
  }

  const cfg = TYPE_CONFIG[type];
  if (!cfg) {
    return res.status(400).json({
      error: "type must be 'video', 'image', or 'profile'",
      type,
    });
  }

  const rawId = typeof req.query?.[cfg.paramName] === 'string'
    ? req.query[cfg.paramName].trim()
    : '';

  if (!rawId) {
    return res.status(400).json({
      error: cfg.paramName + ' required for type=' + type,
      expected_param: cfg.paramName,
      type,
    });
  }

  // Optional client hint — used only when the DB row has no bucket name
  // recorded (legacy rows). Ignored when the row already knows its bucket.
  const queryBucketLabel = typeof req.query?.bucket === 'string'
    ? req.query.bucket.trim()
    : null;

  // ── look up storage key + bucket name ─────────────────────────────
  let row;
  try {
    row = await lookupRow(cfg, rawId);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }

  if (!row.found) {
    return res.status(404).json({
      error: cfg.idField + ' not found',
      [cfg.idField]: rawId,
      type,
    });
  }

  if (!row.key) {
    return res.status(404).json({
      error: type + ' not yet materialized for this ' + cfg.idField,
      [cfg.idField]: rawId,
      type,
    });
  }

  // ── resolve bucket config ─────────────────────────────────────────
  let bucketCfg;
  try {
    bucketCfg = resolveBucketConfig(row.bucketName, queryBucketLabel);
  } catch (e) {
    return res.status(500).json({
      error: 'bucket resolution failed: ' + e.message,
      [cfg.idField]: rawId,
      type,
      db_bucket: row.bucketName || null,
    });
  }

  const s3 = getS3Client(bucketCfg);

  // ── sign ──────────────────────────────────────────────────────────
  let signed;
  try {
    signed = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: bucketCfg.bucketName,
        Key:    row.key,
      }),
      { expiresIn: SIGNED_TTL },
    );
  } catch (e) {
    return res.status(500).json({
      error: 'signing failed: ' + e.message,
      bucket:      bucketCfg.label,
      bucket_name: bucketCfg.bucketName,
    });
  }

  // ── respond ───────────────────────────────────────────────────────
  const wantsJson =
    req.query?.json === '1' ||
    req.query?.redirect === '0' ||
    String(req.headers.accept || '').includes('application/json');

  if (wantsJson) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      [cfg.idField]: rawId,
      type,
      key:         row.key,
      bucket:      bucketCfg.label,
      bucket_name: bucketCfg.bucketName,
      url:         signed,
      expiresIn:   SIGNED_TTL,
    });
  }

  res.setHeader('Cache-Control', `public, max-age=${CACHE_TTL}`);
  res.statusCode = 307;
  res.setHeader('Location', signed);
  return res.end();
}
