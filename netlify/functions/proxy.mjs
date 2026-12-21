// Same-origin proxy for Dailymotion playlists, media segments and thumbnails.
// Dailymotion's CDN only allows its own origins via CORS, so the browser
// fetches everything through this function instead.
// Runs as a Netlify Function v2 (Web Request/Response API).

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_DOMAINS = ['dailymotion.com', 'dmcdn.net', 'dmcdn.com'];

export const config = { path: '/api/proxy' };

function isAllowedUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function errorResponse(status, message) {
  return new Response(JSON.stringify({ error: 'proxy_error', message }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export default async function handler(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return errorResponse(405, 'Method not allowed.');
  }

  const { searchParams } = new URL(req.url);
  const target = searchParams.get('u');
  if (!target) return errorResponse(400, 'Missing "u" query parameter.');
  if (!isAllowedUrl(target)) return errorResponse(400, 'URL is not a Dailymotion media URL.');

  const upstreamHeaders = {
    'User-Agent': UA,
    Referer: 'https://www.dailymotion.com/',
    Origin: 'https://www.dailymotion.com',
    Accept: '*/*',
  };
  const range = req.headers.get('range');
  if (range) upstreamHeaders.Range = range;

  let currentUrl = target;
  let upstream;
  try {
    // Follow redirects manually so we can validate every hop (prevents SSRF).
    for (let hop = 0; hop < 4; hop++) {
      upstream = await fetch(currentUrl, {
        method: 'GET',
        headers: upstreamHeaders,
        redirect: 'manual',
        signal: req.signal,
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get('location');
        if (!location) break;
        const next = new URL(location, currentUrl).href;
        if (!isAllowedUrl(next)) return errorResponse(502, 'Upstream redirected to a disallowed host.');
        currentUrl = next;
        // Drain/cancel the redirect body to free the connection.
        try {
          await upstream.body?.cancel();
        } catch {
          /* ignore */
        }
        continue;
      }
      break;
    }
  } catch (err) {
    if (err?.name === 'AbortError') return new Response(null, { status: 499 });
    return errorResponse(502, 'Could not reach Dailymotion CDN.');
  }

  if (!upstream) return errorResponse(502, 'Could not reach Dailymotion CDN.');
  if (upstream.status >= 300 && upstream.status < 400) {
    return errorResponse(502, 'Too many redirects.');
  }

  const headers = new Headers();
  // Deliberately don't forward content-length/content-encoding: fetch already
  // decodes the body, and omitting content-length keeps responses streaming
  // friendly for Netlify's proxy layer (including `netlify dev`).
  const forward = ['content-type', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
  for (const name of forward) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set(
    'Cache-Control',
    upstream.ok ? 'public, max-age=3600' : 'no-store'
  );

  if (req.method === 'HEAD' || !upstream.body) {
    return new Response(null, { status: upstream.status, headers });
  }

  // Buffer the body (playlists, segments and thumbnails are small) so the
  // response works reliably with both Netlify's runtime and `netlify dev`.
  let body;
  try {
    body = await upstream.arrayBuffer();
  } catch {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    return errorResponse(502, 'Failed to read response from Dailymotion CDN.');
  }

  return new Response(body, { status: upstream.status, headers });
}
