// api/uploadImageToB2.js
import { createClient } from '@libsql/client';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'node:stream';

/* ---------- env ---------- */
const REQUIRED = [
  'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'API_KEY',
  'B2_ENDPOINT', 'B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET_NAME',
];
const MISSING = REQUIRED.filter(k => !process.env[k]);

const db = MISSING.length === 0 ? createClient({
  url: process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
}) : null;

const s3 = MISSING.length === 0 ? new S3Client({
  endpoint: process.env.B2_ENDPOINT,
  region: process.env.B2_REGION || 'us-east-005',
  credentials: {
    accessKeyId: process.env.B2_KEY_ID,
    secretAccessKey: process.env.B2_APP_KEY,
  },
  forcePathStyle: true,
}) : null;

const FETCH_TIMEOUT_MS = 30_000;

/* ---------- helpers ---------- */
function safeName(s, max = 100) {
  return String(s ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, max);
}

async function fetchAndUpload(url, key, contentType) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`fetch HTTP ${res.status}`);
  if (!res.body) throw new Error('empty response body');
  
  // Peek the first chunk so we can reject zero-byte payloads instead of
  // silently uploading an empty object.
  const reader = res.body.getReader();
  const first = await reader.read();
  if (first.done || !first.value || first.value.length === 0) {
    throw new Error('empty image body');
  }
  
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(first.value);
    },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) return controller.close();
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  
  await new Upload({
    client: s3,
    params: {
      Bucket: process.env.B2_BUCKET_NAME,
      Key: key,
      Body: Readable.fromWeb(stream),
      ContentType: contentType,
    },
  }).done();
}

/* ---------- handler ---------- */
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  
  if (MISSING.length > 0) {
    return res.status(500).json({ error: 'missing env vars: ' + MISSING.join(', ') });
  }
  if (req.headers['x-api-key'] !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  
  let body = req.body;
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    try { body = JSON.parse(body); }
    catch { return res.status(400).json({ error: 'body is not valid JSON' }); }
  }
  if (!body || typeof body !== 'object') body = {};
  
  const { image_cdn, file_key } = body;
  if (!image_cdn) return res.status(400).json({ error: 'image_cdn required' });
  if (!file_key) return res.status(400).json({ error: 'file_key required' });
  
  const baseName = safeName(file_key);
  const imageKey = `images/${baseName}.jpg`;
  
  /* --- 1. upload to B2 --- */
  let imageError = null;
  try {
    await fetchAndUpload(image_cdn, imageKey, 'image/jpeg');
  } catch (e) {
    imageError = e.message;
  }
  
  if (imageError) {
    // Contract: nothing is written to the DB on failure. No status flips.
    return res.status(502).json({
      success: false,
      file_key,
      image_key: null,
      image_error: imageError,
      db_updated: false,
    });
  }
  
  /* --- 2. DB: image_key only. Nothing else is touched. --- */
  try {
    const r = await db.execute({
      sql: `UPDATE "b2_cloud" SET "image_key" = ? WHERE "file_key" = ?`,
      args: [imageKey, file_key],
    });
    if (r.rowsAffected === 0) {
      console.warn('[upload-image] 0 rows updated (file_key not found)',
        'file_key=', JSON.stringify(file_key));
    } else {
      console.log('[upload-image] rowsAffected=', r.rowsAffected,
        'file_key=', JSON.stringify(file_key));
    }
  } catch (e) {
    console.error('[upload-image] DB FAILED', e.message, 'file_key=', JSON.stringify(file_key));
    return res.status(500).json({
      success: false,
      file_key,
      image_key: null,
      image_error: null,
      error: 'DB update failed: ' + e.message,
      db_updated: false,
    });
  }
  
  return res.status(200).json({
    success: true,
    file_key,
    image_key: imageKey,
    image_error: null,
    db_updated: true,
  });
}
