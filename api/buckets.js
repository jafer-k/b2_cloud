// api/buckets.js  —  TEMPORARY. Delete after env-var verification.
export const config = { runtime: 'edge' };

const MASK_PATTERN = /KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/i;

function readFirst(...names) {
  for (const name of names) {
    const v = process.env[name];
    if (v != null && v !== '') return { value: v, from: name };
  }
  return { value: null, from: null };
}

function mask(v) {
  if (v == null || v === '') return v;
  if (v.length <= 8) return '•'.repeat(v.length);
  return v.slice(0, 4) + '…' + v.slice(-4);
}

export default async function handler(request) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '86400',
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405, headers: cors });
  }

  if (request.headers.get('x-api-key') !== process.env.API_KEY) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: { ...cors, 'Content-Type': 'application/json' },
    });
  }

  const url = new URL(request.url);
  const reveal = url.searchParams.get('reveal') === '1';

  // Primary vars the user asked for
  const requested = {
    B2_BUCKET_NAME:  readFirst('B2_BUCKET_NAME', 'B2_BUCKET'),
    B2_KEY_ID:       readFirst('B2_KEY_ID', 'B2_KEYID', 'B2_ACCESS_KEY_ID'),
    B2_APP_KEY:      readFirst('B2_APP_KEY', 'B2_APPLICATION_KEY', 'B2_SECRET_KEY', 'B2_SECRET'),
    B2_REGION:       readFirst('B2_REGION'),
    B2_ENDPOINT:     readFirst('B2_ENDPOINT', 'B2_S3_ENDPOINT', 'B2_URL'),
    PUBLIC_BASE_URL: readFirst('PUBLIC_BASE_URL', 'PUBLIC_URL', 'PUBLIC_BASE'),
  };
// ── parse BUCKETS (multi-bucket JSON) ──────────────────────────────
let parsedBuckets = {};
let bucketsError = null;

if (process.env.BUCKETS) {
  try {
    const p = JSON.parse(process.env.BUCKETS);
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      parsedBuckets = p;
    } else {
      bucketsError = 'BUCKETS must be a JSON object keyed by bucket name';
    }
  } catch (e) {
    bucketsError = 'BUCKETS is not valid JSON: ' + e.message;
  }
}

const bucketNames = Object.keys(parsedBuckets);

// Per-bucket config, masked using the same rule as the top-level vars
const bucketsOut = {};
for (const [name, cfg] of Object.entries(parsedBuckets)) {
  const out = {};
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
    for (const [k, v] of Object.entries(cfg)) {
      const isString   = typeof v === 'string';
      const shouldMask = !reveal && MASK_PATTERN.test(k);
      out[k] = {
        present: v != null && v !== '',
        value:   isString && shouldMask ? mask(v) : v,
        masked:  isString && shouldMask,
        length:  isString ? v.length : 0,
      };
    }
  }
  bucketsOut[name] = out;
}
  const vars = {};
  for (const [key, { value, from }] of Object.entries(requested)) {
    const present = value != null && value !== '';
    const shouldMask = !reveal && MASK_PATTERN.test(key);
    vars[key] = {
      present,
      value: present ? (shouldMask ? mask(value) : value) : null,
      masked: present && shouldMask,
      source: from,           // which env var actually supplied the value
      length: present ? value.length : 0,
    };
  }

  // Extra context — helps you see which deployment/env you're reading
  const context = {
    NODE_ENV:      process.env.NODE_ENV      ?? null,
    VERCEL_ENV:    process.env.VERCEL_ENV    ?? null,   // production | preview | development
    VERCEL_URL:    process.env.VERCEL_URL    ?? null,
    VERCEL_REGION: process.env.VERCEL_REGION ?? null,
    VERCEL_GIT_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
  };

  // Which other B2-ish env vars exist at all (names only, no values)
  const ALL_ENV_KEYS = Object.keys(process.env);
  const b2Siblings = ALL_ENV_KEYS
    .filter(k => /^B2_/i.test(k) && !Object.prototype.hasOwnProperty.call(requested, k))
    .sort();

  return new Response(
    JSON.stringify(
      {
        checkedAt: new Date().toISOString(),
        reveal,
        vars,
        context,
        otherB2Vars: b2Siblings,
        hint: 'Append ?reveal=1 to unmask secrets (API key required).',
        bucketCount: bucketNames.length,
        bucketNames,
        buckets: bucketsOut,
        bucketsError,
      },
      null,
      2
    ),
    {
      status: 200,
      headers: {
        ...cors,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
      },
    }
  );
}
