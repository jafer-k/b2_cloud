// api/uploadMedia.js
import { createClient } from '@libsql/client';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable, Transform } from 'node:stream';

/* ---------- env ---------- */
const REQUIRED = [
  'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'API_KEY',
  'B2_ENDPOINT', 'B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET_NAME',
];
const MISSING = REQUIRED.filter(k => !process.env[k]);

const db = MISSING.length === 0 ? createClient({
  url:       process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
}) : null;

const s3 = MISSING.length === 0 ? new S3Client({
  endpoint: process.env.B2_ENDPOINT,
  region:   process.env.B2_REGION || 'us-east-005',
  credentials: {
    accessKeyId:     process.env.B2_KEY_ID,
    secretAccessKey: process.env.B2_APP_KEY,
  },
  forcePathStyle: true,
}) : null;

/* ---------- helpers ---------- */
function safeName(s, max = 100) {
  return String(s ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, max);
}

/**
 * Guess image format from the URL's extension or ?format= query param.
 * Returns { ext, mime } or null when nothing recognizable is present.
 */
function detectImageFormat(url) {
  if (!url) return null;
  const u = String(url).toLowerCase();
  if (/\.png(\?|$|&|#)/.test(u)   || /[?&]format=png\b/.test(u))   return { ext: 'png',  mime: 'image/png'  };
  if (/\.webp(\?|$|&|#)/.test(u)  || /[?&]format=webp\b/.test(u))  return { ext: 'webp', mime: 'image/webp' };
  if (/\.gif(\?|$|&|#)/.test(u)   || /[?&]format=gif\b/.test(u))   return { ext: 'gif',  mime: 'image/gif'  };
  if (/\.jpe?g(\?|$|&|#)/.test(u) || /[?&]format=jpe?g\b/.test(u)) return { ext: 'jpg',  mime: 'image/jpeg' };
  return null;
}

/**
 * Fetch a remote URL and stream it to B2 under `key`.
 * When trackSize is true, counts bytes and returns the total.
 * Returns null when trackSize is false (no counting overhead).
 */
async function fetchAndUpload(url, key, contentType, trackSize) {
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
      Bucket:      process.env.B2_BUCKET_NAME,
      Key:         key,
      Body:        body,
      ContentType: contentType,
    },
  }).done();

  return bytes;
}

/* ---------- action handlers ---------- */
async function handleVideo(fileKey, videoCdn) {
  const videoKey = `videos/${safeName(fileKey)}.mp4`;

  let videoSize = null;
  let videoError = null;
  try {
    videoSize = await fetchAndUpload(videoCdn, videoKey, 'video/mp4', true);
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
    }
  } catch (e) {
    return {
      http: 500,
      body: {
        success: false,
        action: 'video',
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
      success:     !videoError,
      action:      'video',
      file_key:    fileKey,
      video_key:   videoError ? null : videoKey,
      video_error: videoError,
      status:      videoError ? 'fail' : 'ok',
      db_updated:  true,
    },
  };
}

async function handleImage(fileKey, imageCdn) {
  const fmt      = detectImageFormat(imageCdn) || { ext: 'jpg', mime: 'image/jpeg' };
  const imageKey = `images/${safeName(fileKey)}.${fmt.ext}`;

  let imageError = null;
  try {
    await fetchAndUpload(imageCdn, imageKey, fmt.mime, false);
  } catch (e) {
    imageError = e.message;
  }

  // Only touch the DB on success — failure leaves image_key NULL so
  // media.pending() naturally picks the row up again next run.
  if (!imageError) {
    try {
      await db.execute({
        sql: `UPDATE "b2_cloud" SET "image_key" = ? WHERE "file_key" = ?`,
        args: [imageKey, fileKey],
      });
    } catch (e) {
      return {
        http: 500,
        body: {
          success: false,
          action: 'image',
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
      file_key:    fileKey,
      image_key:   imageError ? null : imageKey,
      image_error: imageError,
      db_updated:  !imageError,
    },
  };
}

async function handleProfile(userId, photo) {
  const fmt      = detectImageFormat(photo) || { ext: 'jpg', mime: 'image/jpeg' };
  const photoKey = `profiles/${safeName(userId)}.${fmt.ext}`;

  let photoError = null;
  try {
    await fetchAndUpload(photo, photoKey, fmt.mime, false);
  } catch (e) {
    photoError = e.message;
  }

  // Only touch the DB on success — failure leaves photo_key NULL so the
  // row can be retried. photo_key is also the "claimed" signal: once set,
  // upsertProfile stops refreshing the other profile fields on this row.
  // photo_url is intentionally NOT written here — it's a downstream field.
  if (!photoError) {
    try {
      await db.execute({
        sql: `UPDATE "profiles" SET "photo_key" = ? WHERE "user_id" = ?`,
        args: [photoKey, userId],
      });
    } catch (e) {
      return {
        http: 500,
        body: {
          success: false,
          action: 'profile',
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
      success:     !photoError,
      action:      'profile',
      user_id:     userId,
      photo_key:   photoError ? null : photoKey,
      photo_error: photoError,
      db_updated:  !photoError,
    },
  };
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

  const { action, file_key, user_id, video_cdn, image_cdn, photo } = body;

  if (!action) {
    return res.status(400).json({ error: 'action required (video | image | profile)' });
  }
  if (!['video', 'image', 'profile'].includes(action)) {
    return res.status(400).json({ error: "action must be 'video', 'image', or 'profile'" });
  }

  if (action === 'video') {
    if (!file_key)  return res.status(400).json({ error: 'file_key required' });
    if (!video_cdn) return res.status(400).json({ error: 'video_cdn required for action=video' });
  } else if (action === 'image') {
    if (!file_key)  return res.status(400).json({ error: 'file_key required' });
    if (!image_cdn) return res.status(400).json({ error: 'image_cdn required for action=image' });
  } else if (action === 'profile') {
    if (!user_id) return res.status(400).json({ error: 'user_id required' });
    if (!photo)   return res.status(400).json({ error: 'photo required for action=profile' });
  }

  const result =
      action === 'video'   ? await handleVideo(file_key, video_cdn)
    : action === 'image'   ? await handleImage(file_key, image_cdn)
    :                        await handleProfile(user_id, photo);

  return res.status(result.http).json(result.body);
}
