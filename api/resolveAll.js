// api/resolveAll.js
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3 = new S3Client({
  endpoint: process.env.B2_ENDPOINT,
  region: process.env.B2_REGION || 'us-east-005',
  credentials: {
    accessKeyId: process.env.B2_KEY_ID,
    secretAccessKey: process.env.B2_APP_KEY,
  },
  forcePathStyle: true,
});

const BUCKET           = process.env.B2_BUCKET_NAME;
const SIGNED_TTL       = 7 * 24 * 60 * 60;
const CACHE_TTL        = 3600;
const ALLOWED_PREFIXES = ['videos/', 'images/'];
const MAX_BATCH        = 500;

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!BUCKET) return res.status(500).json({ error: 'B2_BUCKET_NAME not configured' });

  if (req.method === 'POST') return handleBatch(req, res);
  if (req.method === 'GET')  return handleSingle(req, res);
  return res.status(405).json({ error: 'GET or POST only' });
}

async function handleBatch(req, res) {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || !Array.isArray(body.keys)) {
    return res.status(400).json({ error: 'body must be { keys: string[] }' });
  }
  if (body.keys.length === 0) {
    return res.status(200).json({ results: [] });
  }
  if (body.keys.length > MAX_BATCH) {
    return res.status(400).json({ error: `too many keys (max ${MAX_BATCH})` });
  }

  // dedupe trimmed strings; keep original inputs for error reporting
  const unique = [...new Set(body.keys.map(k => typeof k === 'string' ? k.trim() : ''))];

  // small internal chunking so a huge batch doesn't hog the event loop
  const results = [];
  for (let i = 0; i < unique.length; i += 50) {
    const slice = unique.slice(i, i + 50);
    const chunk = await Promise.all(slice.map(async (key) => {
      if (!key) {
        return { key, error: 'empty key' };
      }
      if (!ALLOWED_PREFIXES.some(p => key.startsWith(p))) {
        return { key, error: 'invalid key prefix' };
      }
      try {
        const url = await getSignedUrl(
          s3,
          new GetObjectCommand({ Bucket: BUCKET, Key: key }),
          { expiresIn: SIGNED_TTL },
        );
        return { key, url, expiresIn: SIGNED_TTL };
      } catch (e) {
        return { key, error: 'signing failed: ' + e.message };
      }
    }));
    results.push(...chunk);
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ results });
}

async function handleSingle(req, res) {
  const key = typeof req.query?.key === 'string' ? req.query.key.trim() : '';
  if (!key) return res.status(400).json({ error: 'key required' });
  if (!ALLOWED_PREFIXES.some(p => key.startsWith(p)))
    return res.status(400).json({ error: 'invalid key prefix' });

  let signed;
  try {
    signed = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: BUCKET, Key: key }),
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
    return res.status(200).json({ key, url: signed, expiresIn: SIGNED_TTL });
  }

  res.setHeader('Cache-Control', `public, max-age=${CACHE_TTL}`);
  res.statusCode = 307;
  res.setHeader('Location', signed);
  return res.end();
}
