// api/resolve.js
import { createClient } from '@libsql/client';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const db = createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const s3 = new S3Client({
  endpoint: process.env.B2_ENDPOINT,
  region:   process.env.B2_REGION || 'us-east-005',
  credentials: {
    accessKeyId:     process.env.B2_KEY_ID,
    secretAccessKey: process.env.B2_APP_KEY,
  },
  forcePathStyle: true,
});

const BUCKET     = process.env.B2_BUCKET_NAME;
const SIGNED_TTL = 7 * 24 * 60 * 60;
const CACHE_TTL  = 3600;

// Per-type contract — mirrors the shape used by the client `resolve.js`.
//   table     — which table the row lives in
//   idColumn  — column used to look up the row
//   keyColumn — column holding the B2 object key to sign
//   paramName — query-string param the caller sends the identifier in
//   idField   — name used in the JSON response (preserves back-compat)
const TYPE_CONFIG = {
  video: {
    table:     'b2_cloud',
    idColumn:  'file_key',
    keyColumn: 'video_key',
    paramName: 'file_key',
    idField:   'file_key',
  },
  image: {
    table:     'b2_cloud',
    idColumn:  'file_key',
    keyColumn: 'image_key',
    paramName: 'file_key',
    idField:   'file_key',
  },
  profile: {
    table:     'profiles',
    idColumn:  'user_id',
    keyColumn: 'photo_key',
    paramName: 'user_id',
    idField:   'user_id',
  },
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET')     return res.status(405).json({ error: 'GET only' });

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
    // Clear hint about which param this type expects, so a caller that
    // sent `file_key` for a profile (or vice versa) can self-correct.
    return res.status(400).json({
      error: cfg.paramName + ' required for type=' + type,
      expected_param: cfg.paramName,
      type,
    });
  }

  if (!BUCKET) return res.status(500).json({ error: 'B2_BUCKET_NAME not configured' });

  // Look up the storage key from the DB
  let storageKey;
  try {
    const q = await db.execute({
      sql: 'SELECT "' + cfg.keyColumn + '" AS k FROM "' + cfg.table + '" WHERE "' + cfg.idColumn + '" = ? LIMIT 1',
      args: [rawId],
    });
    if (q.rows.length === 0) {
      return res.status(404).json({
        error: cfg.idField + ' not found',
        [cfg.idField]: rawId,
        type,
      });
    }
    storageKey = q.rows[0].k;
  } catch (e) {
    return res.status(500).json({ error: 'db lookup failed: ' + e.message });
  }

  if (!storageKey) {
    return res.status(404).json({
      error: type + ' not yet materialized for this ' + cfg.idField,
      [cfg.idField]: rawId,
      type,
    });
  }

  // Sign
  let signed;
  try {
    signed = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: BUCKET, Key: storageKey }),
      { expiresIn: SIGNED_TTL },
    );
  } catch (e) {
    return res.status(500).json({ error: 'signing failed: ' + e.message });
  }

  const wantsJson =
    req.query?.json === '1' ||
    req.query?.redirect === '0' ||
    String(req.headers.accept || '').includes('application/json');

  if (wantsJson) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      [cfg.idField]: rawId,
      type,
      key: storageKey,
      url: signed,
      expiresIn: SIGNED_TTL,
    });
  }

  res.setHeader('Cache-Control', `public, max-age=${CACHE_TTL}`);
  res.statusCode = 307;
  res.setHeader('Location', signed);
  return res.end();
}
