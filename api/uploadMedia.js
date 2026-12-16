// api/uploadMedia.js
import { createClient } from '@libsql/client';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable, Transform } from 'node:stream';

/* ---------- env ---------- */
const ALWAYS_REQUIRED = ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'API_KEY'];
const FALLBACK_REQUIRED = ['B2_ENDPOINT', 'B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET_NAME'];

const MISSING_ALWAYS = ALWAYS_REQUIRED.filter(k => !process.env[k]);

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

const MISSING_FALLBACK = process.env.BUCKETS
  ? []
  : FALLBACK_REQUIRED.filter(k => !process.env[k]);

const MISSING = [...MISSING_ALWAYS, ...MISSING_FALLBACK];

const DB_READY = MISSING_ALWAYS.length === 0;
const db = DB_READY ? createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
}) : null;

/* ---------- batch tuning ---------- */
const MAX_ITEMS = 50;
const CONCURRENCY = 3;

/* ---------- bucket config + S3 client cache ---------- */
const s3Cache = new Map();

function resolveBucketConfig(bucketLabel) {
  if (!bucketLabel) {
    const missing = FALLBACK_REQUIRED.filter(k => !process.env[k]);
    if (missing.length > 0) {
      throw new Error(
        'no bucket specified and top-level ' + missing.join(', ') + ' not set. ' +
        (BUCKETS
          ? 'Send "bucket": "<name>" to select one from BUCKETS.'
          : 'Set BUCKETS or the top-level B2_* env vars.')
      );
    }
    return {
      label:      '__default__',
      bucketName: process.env.B2_BUCKET_NAME,
      endpoint:   process.env.B2_ENDPOINT,
      keyId:      process.env.B2_KEY_ID,
      appKey:     process.env.B2_APP_KEY,
      region:     process.env.B2_REGION || 'us-east-005',
    };
  }

  if (!BUCKETS) {
    throw new Error(
      'bucket "' + bucketLabel + '" requested but BUCKETS env var is not set' +
      (BUCKETS_ERROR ? ' (' + BUCKETS_ERROR + ')' : '')
    );
  }

  const cfg = BUCKETS[bucketLabel];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(
      'bucket "' + bucketLabel + '" not found in BUCKETS' +
      (Object.keys(BUCKETS).length
        ? ' (available: ' + Object.keys(BUCKETS).join(', ') + ')'
        : ' (BUCKETS is empty)')
    );
  }

  const required = ['B2_BUCKET_NAME', 'B2_ENDPOINT', 'B2_KEY_ID', 'B2_APP_KEY'];
  for (const k of required) {
    if (typeof cfg[k] !== 'string' || !cfg[k]) {
      throw new Error(
        'BUCKETS["' + bucketLabel + '"].' + k + ' is missing or not a string'
      );
    }
  }

  return {
    label:      bucketLabel,
    bucketName: cfg.B2_BUCKET_NAME,
    endpoint:   cfg.B2_ENDPOINT,
    keyId:      cfg.B2_KEY_ID,
    appKey:     cfg.B2_APP_KEY,
    region:     cfg.B2_REGION || process.env.B2_REGION || 'us-east-005',
  };
}

function getS3Client(cfg) {
  if (s3Cache.has(cfg.label)) return s3Cache.get(cfg.label);
  const client = new S3Client({
    endpoint: cfg.endpoint,
    region:   cfg.region,
    credentials: {
      accessKeyId:     cfg.keyId,
      secretAccessKey: cfg.appKey,
    },
    forcePathStyle: true,
  });
  s3Cache.set(cfg.label, client);
  return client;
}

/* ---------- helpers ---------- */
function safeName(s, max = 100) {
  return String(s ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, max);
}

function detectImageFormat(url) {
  if (!url) return null;
  const u = String(url).toLowerCase();
  if (/\.png(\?|$|&|#)/.test(u)   || /[?&]format=png\b/.test(u))   return { ext: 'png',  mime: 'image/png'  };
  if (/\.webp(\?|$|&|#)/.test(u)  || /[?&]format=webp\b/.test(u))  return { ext: 'webp', mime: 'image/webp' };
  if (/\.gif(\?|$|&|#)/.test(u)   || /[?&]format=gif\b/.test(u))   return { ext: 'gif',  mime: 'image/gif'  };
  if (/\.jpe?g(\?|$|&|#)/.test(u) || /[?&]format=jpe?g\b/.test(u)) return { ext: 'jpg',  mime: 'image/jpeg' };
  return null;
}

async function fetchAndUpload(url, key, contentType, trackSize, s3, bucketName) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`fetch HTTP ${res.status}`);
  if (!res.body) throw new Error('empty response body');

  let body = Readable.fromWeb(res.body);
  let bytes = null;

  if (trackSize) {
    bytes = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) { bytes += chunk.length; cb(null, chunk); },
    });
    body.pipe(counter);
    body = counter;
  }

  await new Upload({
    client: s3,
    params: {
      Bucket:      bucketName,
      Key:         key,
      Body:        body,
      ContentType: contentType,
    },
  }).done();

  return bytes;
}

async function writeBucketColumn(table, idCol, idVal, columns, bucketName) {
  for (const col of columns) {
    try {
      await db.execute({
        sql:  `UPDATE "${table}" SET "${col}" = ? WHERE "${idCol}" = ?`,
        args: [bucketName, idVal],
      });
      return col;
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (/no such column|unknown column|column .* does not exist/i.test(msg)) {
        continue;
      }
      console.warn(`[uploadMedia] bucket column write to "${col}" failed:`, msg);
      return null;
    }
  }
  return null;
}

/* ---------- action handlers ---------- */
async function handleVideo(fileKey, videoCdn, bucketCfg) {
  const s3 = getS3Client(bucketCfg);
  const videoKey = `videos/${safeName(fileKey)}.mp4`;

  let videoSize = null;
  let videoError = null;
  try {
    videoSize = await fetchAndUpload(
      videoCdn, videoKey, 'video/mp4', true, s3, bucketCfg.bucketName
    );
  } catch (e) {
    videoError = e.message;
  }

  const nowMs = Date.now();

  try {
    if (videoError) {
      await db.execute({
        sql: `UPDATE "b2_cloud" SET "status" = 'fail' WHERE "file_key" = ?`,
        args: [fileKey],
      });
    } else {
      await db.execute({
        sql: `UPDATE "b2_cloud"
                 SET "video_key"  = ?,
                     "file_size"  = ?,
                     "status"     = 'ok',
                     "created_at" = ?
               WHERE "file_key"   = ?`,
        args: [videoKey, videoSize, nowMs, fileKey],
      });
      await writeBucketColumn(
        'b2_cloud', 'file_key', fileKey,
        ['b2_bucket_video'],
        bucketCfg.bucketName
      );
    }
  } catch (e) {
    return {
      http: 500,
      body: {
        success: false,
        action: 'video',
        bucket: bucketCfg.label,
        bucket_name: bucketCfg.bucketName,
        file_key: fileKey,
        db_updated: false,
        error: 'DB update failed: ' + e.message,
        video_error: videoError,
      },
    };
  }

  return {
    http: videoError ? 502 : 200,
    body: {
      success: !videoError,
      action: 'video',
      bucket: bucketCfg.label,
      bucket_name: bucketCfg.bucketName,
      file_key: fileKey,
      video_key: videoError ? null : videoKey,
      video_error: videoError,
      status: videoError ? 'fail' : 'ok',
      db_updated: true,
    },
  };
}

async function handleImage(fileKey, imageCdn, bucketCfg) {
  const s3       = getS3Client(bucketCfg);
  const fmt      = detectImageFormat(imageCdn) || { ext: 'jpg', mime: 'image/jpeg' };
  const imageKey = `images/${safeName(fileKey)}.${fmt.ext}`;

  let imageError = null;
  try {
    await fetchAndUpload(
      imageCdn, imageKey, fmt.mime, false, s3, bucketCfg.bucketName
    );
  } catch (e) {
    imageError = e.message;
  }

  if (!imageError) {
    try {
      await db.execute({
        sql:  `UPDATE "b2_cloud" SET "image_key" = ? WHERE "file_key" = ?`,
        args: [imageKey, fileKey],
      });
      await writeBucketColumn(
        'b2_cloud', 'file_key', fileKey,
        ['b2_bucket_image'],
        bucketCfg.bucketName
      );
    } catch (e) {
      return {
        http: 500,
        body: {
          success: false,
          action: 'image',
          bucket:      bucketCfg.label,
          bucket_name: bucketCfg.bucketName,
          file_key: fileKey,
          db_updated: false,
          error: 'DB update failed: ' + e.message,
          image_error: null,
        },
      };
    }
  }

  return {
    http: imageError ? 502 : 200,
    body: {
      success:     !imageError,
      action:      'image',
      bucket:      bucketCfg.label,
      bucket_name: bucketCfg.bucketName,
      file_key:    fileKey,
      image_key:   imageError ? null : imageKey,
      image_error: imageError,
      db_updated:  !imageError,
    },
  };
}

async function handleProfile(userId, photo, bucketCfg) {
  const s3 = getS3Client(bucketCfg);
  const fmt = detectImageFormat(photo) || { ext: 'jpg', mime: 'image/jpeg' };
  const photoKey = `profiles/${safeName(userId)}.${fmt.ext}`;

  let photoError = null;
  try {
    await fetchAndUpload(
      photo, photoKey, fmt.mime, false, s3, bucketCfg.bucketName
    );
  } catch (e) {
    photoError = e.message;
  }

  if (!photoError) {
    try {
      await db.execute({
        sql: `UPDATE "profiles" SET "photo_key" = ? WHERE "user_id" = ?`,
        args: [photoKey, userId],
      });
      await writeBucketColumn(
        'profiles', 'user_id', userId,
        ['b2_bucket_photo'],
        bucketCfg.bucketName
      );
    } catch (e) {
      return {
        http: 500,
        body: {
          success: false,
          action: 'profile',
          bucket: bucketCfg.label,
          bucket_name: bucketCfg.bucketName,
          user_id: userId,
          db_updated: false,
          error: 'DB update failed: ' + e.message,
          photo_error: null,
        },
      };
    }
  }

  return {
    http: photoError ? 502 : 200,
    body: {
      success: !photoError,
      action: 'profile',
      bucket: bucketCfg.label,
      bucket_name: bucketCfg.bucketName,
      user_id: userId,
      photo_key: photoError ? null : photoKey,
      photo_error: photoError,
      db_updated: !photoError,
    },
  };
}

/* ---------- per-item validation + dispatch ---------- */
// `allowedActions` restricts which actions this path accepts:
//  - single-item mode:  ['video', 'image', 'profile']
//  - batch mode:        ['video', 'image']
// Same validation order as the original handler (action → bucket →
// action-specific fields) so single-item error messages stay verbatim.
function prepareItem(item, allowedActions) {
  if (!item || typeof item !== 'object') {
    return { ok: false, http: 400, error: 'item must be an object' };
  }

  const { action, bucket, file_key, user_id, video_cdn, image_cdn, photo } = item;

  if (!action) {
    return { ok: false, http: 400, error: 'action required (video | image | profile)' };
  }
  if (!['video', 'image', 'profile'].includes(action)) {
    return { ok: false, http: 400, error: "action must be 'video', 'image', or 'profile'" };
  }
  if (!allowedActions.includes(action)) {
    return {
      ok: false,
      http: 400,
      error: "action '" + action + "' is not allowed in batch mode (allowed: " +
             allowedActions.join(', ') + ')',
    };
  }

  let bucketLabel = null;
  if (bucket != null && bucket !== '') {
    if (typeof bucket !== 'string') {
      return { ok: false, http: 400, error: 'bucket must be a string' };
    }
    bucketLabel = bucket;
  }

  let bucketCfg;
  try {
    bucketCfg = resolveBucketConfig(bucketLabel);
  } catch (e) {
    return { ok: false, http: 400, error: e.message };
  }

  if (action === 'video') {
    if (!file_key)  return { ok: false, http: 400, error: 'file_key required' };
    if (!video_cdn) return { ok: false, http: 400, error: 'video_cdn required for action=video' };
  } else if (action === 'image') {
    if (!file_key)  return { ok: false, http: 400, error: 'file_key required' };
    if (!image_cdn) return { ok: false, http: 400, error: 'image_cdn required for action=image' };
  } else if (action === 'profile') {
    if (!user_id) return { ok: false, http: 400, error: 'user_id required' };
    if (!photo)   return { ok: false, http: 400, error: 'photo required for action=profile' };
  }

  return { ok: true, action, bucketCfg, file_key, user_id, video_cdn, image_cdn, photo };
}

async function runItem(item, index) {
  const prepared = prepareItem(item, ['video', 'image']);
  if (!prepared.ok) {
    return { index, success: false, http: prepared.http, error: prepared.error };
  }

  const { action, bucketCfg, file_key, video_cdn, image_cdn } = prepared;

  try {
    const result =
        action === 'video' ? await handleVideo(file_key, video_cdn, bucketCfg)
      :                      await handleImage(file_key, image_cdn, bucketCfg);
    return { index, http: result.http, ...result.body };
  } catch (e) {
    return { index, success: false, http: 500, error: (e && e.message) || String(e) };
  }
}

/* ---------- handler ---------- */
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST')    return res.status(405).json({ error: 'POST only' });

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

  const isBatch = Array.isArray(body.items);

  /* ---------- single-item mode (backward compatible) ---------- */
  if (!isBatch) {
    const prepared = prepareItem(body, ['video', 'image', 'profile']);
    if (!prepared.ok) {
      return res.status(prepared.http).json({ error: prepared.error });
    }

    const { action, bucketCfg, file_key, user_id, video_cdn, image_cdn, photo } = prepared;

    const result =
        action === 'video'   ? await handleVideo(file_key, video_cdn, bucketCfg)
      : action === 'image'   ? await handleImage(file_key, image_cdn, bucketCfg)
      :                        await handleProfile(user_id, photo, bucketCfg);

    return res.status(result.http).json(result.body);
  }

  /* ---------- batch mode ---------- */
  const items = body.items;

  if (items.length === 0) {
    return res.status(400).json({ error: 'items array is empty' });
  }
  if (items.length > MAX_ITEMS) {
    return res.status(400).json({ error: 'too many items (max ' + MAX_ITEMS + ')' });
  }

  const t0 = Date.now();
  const results = [];

  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const chunk = items.slice(i, i + CONCURRENCY);
    const startIdx = i;

    const settled = await Promise.allSettled(
      chunk.map((item, j) => runItem(item, startIdx + j))
    );

    for (let k = 0; k < settled.length; k++) {
      const s = settled[k];
      const index = startIdx + k;
      if (s.status === 'fulfilled') {
        results.push(s.value);
      } else {
        const msg = s.reason && s.reason.message ? s.reason.message : String(s.reason);
        results.push({ index, success: false, http: 500, error: msg });
      }
    }
  }

  const succeeded = results.filter(r => r.success === true).length;
  const failed = results.length - succeeded;

  return res.status(200).json({
    success:   failed === 0,
    total:     results.length,
    succeeded: succeeded,
    failed:    failed,
    elapsedMs: Date.now() - t0,
    results:   results,
  });
}
