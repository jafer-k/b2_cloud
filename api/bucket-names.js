// api/bucket-names.js
export const config = { runtime: 'edge' };

export default async function handler(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
    }});
  }
  if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
  if (request.headers.get('x-api-key') !== process.env.API_KEY) {
    return new Response('unauthorized', { status: 401 });
  }
  let names = [];
  try {
    const p = JSON.parse(process.env.BUCKETS || '{}');
    if (p && typeof p === 'object' && !Array.isArray(p)) names = Object.keys(p);
  } catch {}
  return new Response(JSON.stringify({ bucketNames: names }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
