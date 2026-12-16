// api/resolve-batch.js
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const REQUIRED_FALLBACK = ['B2_ENDPOINT', 'B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET_NAME'];

let BUCKETS = null;
let BUCKETS_ERROR = null;
if (process.env.BUCKETS) {
  try {
    const p = JSON.parse(process.env.BUCKETS);
    if (p && typeof p === 'object' && !Array.isArray(p)) BUCKETS = p;
    else BUCKETS_ERROR = 'BUCKETS must be a JSON object';
  } catch (e) {
    BUCKETS_ERROR = 'BUCKETS invalid JSON: ' + e.message;
  }
}

const SIGNED_TTL = 7 * 24 * 60 * 60;
const MAX_ITEMS  = 5000;

const s3Cache = new Map();

function normalize(cfg, label, bucketNameOverride) {
  const bucketName = bucketNameOverride || cfg.B2_BUCKET_NAME;
  if (!bucketName)      throw new Error('bucket "' + label + '" has no B2_BUCKET_NAME');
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

function resolveBucketConfig(bucketName) {
  if (!bucketName) {
    const missing = REQUIRED_FALLBACK.filter(k => !process.env[k]);
    if (missing.length) {
      throw new Error('no bucket and fallback env vars missing: ' + missing.join(', '));
    }
    return normalize(process.env, '__default__');
  }
  if (BUCKETS && BUCKETS[bucketName]) {
    return normalize(BUCKETS[bucketName], bucketName);
  }
  if (BUCKETS) {
    for (const [label, cfg] of Object.entries(BUCKETS)) {
      if (cfg && cfg.B2_BUCKET_NAME === bucketName) {
        return normalize(cfg, label);
      }
    }
  }
  if (process.env.B2_BUCKET_NAME === bucketName && process.env.B2_KEY_ID) {
    return normalize(process.env, '__default__');
  }
  if (process.env.B2_KEY_ID && process.env.B2_APP_KEY && process.env.B2_ENDPOINT) {
    return normalize(process.env, '__default__', bucketName);
  }
  throw new Error(
    'bucket "' + bucketName + '" not in BUCKETS and no fallback B2_* env vars' +
    (BUCKETS_ERROR ? ' (' + BUCKETS_ERROR + ')' : '')
  );
}

function getS3Client(cfg) {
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

/**
 * Build the Content-Disposition header value that forces browser download.
 * Uses `key.split('/').pop()` as the filename (the last path segment).
 * Backslashes and quotes are escaped for the quoted-string form — this is
 * the S3-compatible `attachment; filename="…"` shape; filenames with
 * non-ASCII chars would need the RFC 5987 `filename*=UTF-8''…` form,
 * but video keys are ASCII so the simple form is sufficient.
 */
function makeAttachmentDisposition(key) {
  const raw = (typeof key === 'string' && key) ? key.split('/').pop() : '';
  const filename = raw || 'file';
  const escaped = filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return 'attachment; filename="' + escaped + '"';
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST')    return res.status(405).json({ error: 'POST only' });

  const apiKey = req.headers['x-api-key'];
  if (!process.env.API_KEY) {
    return res.status(500).json({ error: 'API_KEY env var not configured' });
  }
  if (apiKey !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) {
    return res.status(400).json({ error: 'items array required' });
  }
  if (items.length > MAX_ITEMS) {
    return res.status(400).json({ error: 'too many items (max ' + MAX_ITEMS + ')' });
  }

  const download = req.body?.download === true;

  const bucketCache = new Map();
  function tryResolve(bucket) {
    if (bucketCache.has(bucket)) return bucketCache.get(bucket);
    try {
      const cfg = resolveBucketConfig(bucket);
      bucketCache.set(bucket, { ok: true, cfg });
      return { ok: true, cfg };
    } catch (e) {
      bucketCache.set(bucket, { ok: false, err: e.message });
      return { ok: false, err: e.message };
    }
  }

  const results = await Promise.all(items.map(async (item) => {
    const key = item && (item.key || item.video_key)
      ? String(item.key || item.video_key)
      : '';
    const bucket = item && item.bucket ? String(item.bucket) : '';
    const user_id = item && item.user_id ? String(item.user_id) : '';
    const file_key = item && item.file_key ? String(item.file_key) : key;

    if (!key || !bucket) {
      return { file_key, key, bucket, user_id, error: 'missing key or bucket' };
    }
    const resolved = tryResolve(bucket);
    if (!resolved.ok) {
      return { file_key, key, bucket, user_id, error: resolved.err };
    }
    try {
      const s3 = getS3Client(resolved.cfg);
      const cmd = { Bucket: resolved.cfg.bucketName, Key: key };
      if (download) {
        cmd.ResponseContentDisposition = makeAttachmentDisposition(key);
      }
      const url = await getSignedUrl(
        s3,
        new GetObjectCommand(cmd),
        { expiresIn: SIGNED_TTL }
      );
      return { file_key, key, bucket, user_id, url, cfg: resolved.cfg };
    } catch (e) {
      return { file_key, key, bucket, user_id, error: 'signing failed: ' + e.message };
    }
  }));

  const signed = {};
  const errors = {};
  for (const r of results) {
    if (r.error) {
      errors[r.file_key] = r.error;
    } else {
      signed[r.file_key] = {
        url:         r.url,
        user_id:     r.user_id,
        file_key:    r.file_key,
        bucket:      r.cfg.label,
        bucket_name: r.cfg.bucketName,
        expiresIn:   SIGNED_TTL,
      };
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ signed, errors });
}
