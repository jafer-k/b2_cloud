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

const COLUMN_BY_TYPE = {
  video: 'video_key',
  image: 'image_key',
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET')     return res.status(405).json({ error: 'GET only' });

  const fileKey = typeof req.query?.file_key === 'string' ? req.query.file_key.trim() : '';
  const type    = typeof req.query?.type === 'string' ? req.query.type.trim().toLowerCase() : '';

  if (!fileKey) return res.status(400).json({ error: 'file_key required' });
  if (!type)    return res.status(400).json({ error: 'type required (video | image)' });

  const column = COLUMN_BY_TYPE[type];
  if (!column) return res.status(400).json({ error: "type must be 'video' or 'image'" });
  if (!BUCKET) return res.status(500).json({ error: 'B2_BUCKET_NAME not configured' });

  // Look up the storage key from the DB
  let storageKey;
  try {
    const q = await db.execute({
      sql: `SELECT "${column}" AS k FROM "b2_cloud" WHERE "file_key" = ? LIMIT 1`,
      args: [fileKey],
    });
    if (q.rows.length === 0) return res.status(404).json({ error: 'file_key not found' });
    storageKey = q.rows[0].k;
  } catch (e) {
    return res.status(500).json({ error: 'db lookup failed: ' + e.message });
  }

  if (!storageKey) {
    return res.status(404).json({
      error: type + ' not yet materialized for this file_key',
      file_key: fileKey,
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
      file_key: fileKey,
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
