// api/uploadImageToB2Batch.js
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

/* ---------- limits ----------
 * All items in a request run in parallel (one wave), so worst-case
 * wall-clock ≈ FETCH_TIMEOUT_MS + DB time. Keep that under your
 * function timeout. Vercel Pro = 60s, so MAX_ITEMS=8 × 30s is safe
 * because they run *concurrently*, not sequentially. Do NOT lower the
 * per-item timeout — B2 fetches can be slow, and one slow item slows
 * the whole batch regardless.
 *
 * Override via env if you need to tune per-deployment.
 */
const FETCH_TIMEOUT_MS = Number(process.env.B2_FETCH_TIMEOUT_MS) || 30_000;
const MAX_ITEMS        = Number(process.env.B2_BATCH_MAX_ITEMS)  || 8;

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

  // Peek the first chunk so we reject zero-byte payloads instead of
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

/* ---------- handler ----------
 * POST { items: [{ file_key, image_cdn }, ...] }
 *   → 200 { results: [{ success, file_key, image_key, image_error, db_updated, error? }], summary }
 *
 * Per-item `success` means the B2 object was written.
 * `db_updated` means the corresponding b2_cloud row was updated.
 * A row can be `success:true, db_updated:false` when file_key isn't in
 * the DB — the object exists in B2 (deterministic key, so retrying is
 * an overwrite), but the row was never pointed at it.
 */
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

  const rawItems = body.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return res.status(400).json({ error: 'items[] required' });
  }
  if (rawItems.length > MAX_ITEMS) {
    return res.status(400).json({
      error: `too many items (${rawItems.length}); max ${MAX_ITEMS} per batch`,
    });
  }

  /* --- 0. validate + de-dupe ---
   * Two items with the same file_key would race on the same B2 key
   * (last write wins) and issue two UPDATEs to the same row, so we
   * process only the first occurrence and mark the rest as errors.
   * Invalid items are reported individually rather than 400ing the
   * whole batch — the caller can inspect `results` and retry only the
   * failed indices.
   */
  const seen = new Map();          // file_key -> index in results
  const results = new Array(rawItems.length);
  const work = [];                 // { idx, file_key, image_cdn }

  for (let i = 0; i < rawItems.length; i++) {
    const it        = rawItems[i] || {};
    const file_key  = typeof it.file_key  === 'string' ? it.file_key  : '';
    const image_cdn = typeof it.image_cdn === 'string' ? it.image_cdn : '';

    if (!file_key) {
      results[i] = { success: false, file_key: '', image_key: null,
                     image_error: 'file_key required', db_updated: false };
      continue;
    }
    if (!image_cdn) {
      results[i] = { success: false, file_key, image_key: null,
                     image_error: 'image_cdn required', db_updated: false };
      continue;
    }
    if (seen.has(file_key)) {
      results[i] = {
        success: false, file_key, image_key: null,
        image_error: `duplicate file_key in batch (first seen at index ${seen.get(file_key)})`,
        db_updated: false,
      };
      continue;
    }
    seen.set(file_key, i);
    results[i] = { success: false, file_key, image_key: null, image_error: null, db_updated: false };
    work.push({ idx: i, file_key, image_cdn });
  }

  if (work.length === 0) {
    return res.status(200).json({
      results,
      summary: {
        total: results.length, uploaded: 0, failed: results.length,
        dbUpdated: 0, notFound: 0, duplicates: results.length,
      },
    });
  }

  /* --- 1. upload all in parallel (single wave, work.length ≤ MAX_ITEMS) --- */
  let cursor = 0;
  async function worker() {
    while (true) {
      const j = cursor++;
      if (j >= work.length) return;
      const { idx, file_key, image_cdn } = work[j];
      const imageKey = `images/${safeName(file_key)}.jpg`;
      try {
        await fetchAndUpload(image_cdn, imageKey, 'image/jpeg');
        results[idx].success   = true;
        results[idx].image_key = imageKey;
      } catch (e) {
        results[idx].success     = false;
        results[idx].image_key   = null;
        results[idx].image_error = e.message;
      }
    }
  }
  await Promise.all(Array.from({ length: work.length }, worker));

  /* --- 2. one DB transaction for all successful uploads --- */
  const uploaded = results.filter(r => r.success);
  if (uploaded.length > 0) {
    const stmts = uploaded.map(r => ({
      sql: `UPDATE "b2_cloud" SET "image_key" = ? WHERE "file_key" = ?`,
      args: [r.image_key, r.file_key],
    }));

    try {
      // libsql's default batch mode is "write" → single transaction.
      // All-or-nothing: one bad statement rolls back every UPDATE.
      const batchResults = await db.batch(stmts);

      for (let k = 0; k < uploaded.length; k++) {
        const r  = uploaded[k];
        const br = batchResults[k];
        const rows = (br && typeof br.rowsAffected === 'number') ? br.rowsAffected : 0;
        if (rows > 0) {
          r.db_updated = true;
        } else {
          // B2 object exists, but no b2_cloud row matched this file_key.
          // Surface it: the row will stay "pending" and be re-uploaded
          // on the next pass (overwrite in B2 — safe, deterministic key).
          r.db_updated = false;
          r.error      = 'db: 0 rows updated (file_key not found)';
          console.warn('[upload-image-batch] 0 rows updated',
            'file_key=', JSON.stringify(r.file_key));
        }
      }
    } catch (e) {
      // Transaction rolled back. The B2 objects exist but no row points
      // at them. Retry is safe: same deterministic B2 key → overwrite,
      // same idempotent UPDATE → no duplicate.
      console.error('[upload-image-batch] DB batch failed', e.message,
        'file_keys=', JSON.stringify(uploaded.map(r => r.file_key)));
      for (const r of uploaded) {
        r.success    = false;
        r.image_key  = null;
        r.db_updated = false;
        r.error      = 'DB batch failed: ' + e.message;
      }
    }
  }

  /* --- 3. summary --- */
  const summary = {
    total:      results.length,
    uploaded:   results.filter(r => r.success).length,
    failed:     results.filter(r => !r.success).length,
    dbUpdated:  results.filter(r => r.db_updated).length,
    notFound:   results.filter(r => r.success && !r.db_updated).length,
  };

  console.log('[upload-image-batch]', JSON.stringify(summary));

  return res.status(200).json({ results, summary });
}
