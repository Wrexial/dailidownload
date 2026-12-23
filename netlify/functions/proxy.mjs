// Same-origin proxy for video playlists, media segments, files and thumbnails.
// Video CDNs rarely allow cross-origin browser requests, so the browser fetches
// everything through this function instead. Any public http(s) URL is allowed
// (with SSRF protection); an optional `ref` parameter sets the Referer so hotlink
// protected CDNs accept the request.
// Runs as a Netlify Function v2 (Web Request/Response API).

import { assertPublicUrl, parsePublicUrl } from '../lib/url-safety.mjs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const config = { path: '/api/proxy' };

const DM_DOMAINS = ['dailymotion.com', 'dmcdn.net', 'dmcdn.com'];

function isDailymotionHost(host) {
  const lower = host.toLowerCase();
  return DM_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

function errorResponse(status, message) {
  return new Response(JSON.stringify({ error: 'proxy_error', message }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function shouldStream(upstream) {
  const type = (upstream.headers.get('content-type') || '').toLowerCase();
  if (type.startsWith('video/') || type.startsWith('audio/')) return true;
  if (type.includes('octet-stream')) return true;
  const length = Number(upstream.headers.get('content-length')) || 0;
  return length > 4 * 1024 * 1024;
}

export default async function handler(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return errorResponse(405, 'Method not allowed.');
  }

  const { searchParams } = new URL(req.url);
  const target = searchParams.get('u');
  if (!target) return errorResponse(400, 'Missing "u" query parameter.');

  let targetUrl;
  try {
    targetUrl = await assertPublicUrl(target);
  } catch {
    return errorResponse(400, 'URL is not an allowed public media URL.');
  }

  let refUrl = null;
  const refParam = searchParams.get('ref');
  if (refParam) {
    try {
      refUrl = parsePublicUrl(refParam);
    } catch {
      refUrl = null;
    }
  }

  const upstreamHeaders = {
    'User-Agent': UA,
    Accept: '*/*',
  };
  if (refUrl) {
    upstreamHeaders.Referer = refUrl.href;
    upstreamHeaders.Origin = refUrl.origin;
  } else if (isDailymotionHost(targetUrl.hostname)) {
    upstreamHeaders.Referer = 'https://www.dailymotion.com/';
    upstreamHeaders.Origin = 'https://www.dailymotion.com';
  }
  const range = req.headers.get('range');
  if (range) upstreamHeaders.Range = range;

  let currentUrl = targetUrl.href;
  let upstream = null;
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
        let next;
        try {
          next = new URL(location, currentUrl).href;
          await assertPublicUrl(next);
        } catch {
          return errorResponse(502, 'Upstream redirected to a disallowed host.');
        }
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
    return errorResponse(502, 'Could not reach the video host.');
  }

  if (!upstream) return errorResponse(502, 'Could not reach the video host.');
  if (upstream.status >= 300 && upstream.status < 400) {
    return errorResponse(502, 'Too many redirects.');
  }

  const headers = new Headers();
  const forward = [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'last-modified',
    'etag',
  ];
  for (const name of forward) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Cache-Control', upstream.ok ? 'public, max-age=3600' : 'no-store');

  if (req.method === 'HEAD' || !upstream.body) {
    return new Response(null, { status: upstream.status, headers });
  }

  // Stream potentially large media bodies instead of buffering them in memory.
  if (shouldStream(upstream)) {
    return new Response(upstream.body, { status: upstream.status, headers });
  }

  // Buffer small responses (playlists, thumbnails) so they work reliably with
  // both Netlify's runtime and `netlify dev`. The body is decoded by fetch, so
  // the upstream content-length may no longer match.
  headers.delete('content-length');
  let body;
  try {
    body = await upstream.arrayBuffer();
  } catch {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    return errorResponse(502, 'Failed to read response from the video host.');
  }

  return new Response(body, { status: upstream.status, headers });
}
