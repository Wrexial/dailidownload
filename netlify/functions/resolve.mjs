// Resolve a Dailymotion video into downloadable stream variants.
// Runs as a Netlify Function v2 (Web Request/Response API).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, copyFileSync, chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DM_HEADERS = {
  'User-Agent': UA,
  Referer: 'https://www.dailymotion.com/',
  Origin: 'https://www.dailymotion.com',
  Accept: '*/*',
};

export const config = { path: '/api/resolve' };

// Dailymotion's manifest host (cdndirector.dailymotion.com) rejects Node's TLS
// fingerprint with 403 E005, while curl gets through. So the master playlist is
// fetched with curl: the bundled static Linux binary in production, or the
// system curl during local development. Everything else uses regular fetch.
const MANIFEST_HEADER_SETS = [
  { 'X-Request-Origin': 'https://www.dailymotion.com' },
  { Origin: 'https://www.dailymotion.com', Referer: 'https://www.dailymotion.com/' },
];

let curlBinsPromise = null;

async function resolveCurlBinaries() {
  if (curlBinsPromise) return curlBinsPromise;
  curlBinsPromise = (async () => {
    const bins = [];
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.join(process.cwd(), 'netlify/bin/curl-linux-x86_64'),
      path.join(process.cwd(), 'bin/curl-linux-x86_64'),
      path.join(here, '../bin/curl-linux-x86_64'),
      path.join(here, '../../netlify/bin/curl-linux-x86_64'),
      '/var/task/netlify/bin/curl-linux-x86_64',
      '/var/task/bin/curl-linux-x86_64',
    ];

    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        const dest = path.join(os.tmpdir(), 'curl-linux-x86_64');
        copyFileSync(candidate, dest);
        chmodSync(dest, 0o755);
        await execFileAsync(dest, ['--version'], { timeout: 5000 });
        bins.push({ label: `bundled:${candidate}`, path: dest });
        break;
      } catch {
        /* not runnable on this platform, try the next candidate */
      }
    }

    try {
      await execFileAsync('curl', ['--version'], { timeout: 5000 });
      bins.push({ label: 'system', path: 'curl' });
    } catch {
      /* no system curl available */
    }

    return bins;
  })();
  return curlBinsPromise;
}

function parseCurlOutput(stdout) {
  const crlf = stdout.indexOf('\r\n\r\n');
  const lf = stdout.indexOf('\n\n');
  let idx = crlf;
  if (idx < 0 || (lf >= 0 && lf < idx)) idx = lf;
  const headerText = idx >= 0 ? stdout.slice(0, idx) : '';
  const body = idx >= 0 ? stdout.slice(idx + (idx === crlf ? 4 : 2)) : stdout;

  let status = 0;
  for (const line of headerText.split(/\r?\n/)) {
    const m = line.match(/^HTTP\/\S+\s+(\d{3})/i);
    if (m) status = Number(m[1]);
  }
  return { status, body };
}

async function curlFetch(url, bin, headerSet) {
  const args = [
    '-sS',
    '--max-time',
    '20',
    '--connect-timeout',
    '8',
    '-H',
    `User-Agent: ${UA}`,
    '-H',
    'Accept: */*',
  ];
  for (const [name, value] of Object.entries(headerSet)) {
    args.push('-H', `${name}: ${value}`);
  }
  args.push('-D', '-', url);
  const { stdout } = await execFileAsync(bin, args, {
    timeout: 25_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parseCurlOutput(stdout);
}

async function fetchManifestText(url) {
  const bins = await resolveCurlBinaries();
  for (const bin of bins) {
    for (const headerSet of MANIFEST_HEADER_SETS) {
      try {
        const { status, body } = await curlFetch(url, bin.path, headerSet);
        if (status === 200 && body.includes('#EXTM3U')) return body;
      } catch {
        /* try the next combination */
      }
    }
  }
  return null;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function extractVideoId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;

  // Raw video id (e.g. x8s5c1k)
  if (/^x[A-Za-z0-9]{4,}$/i.test(s)) return s;

  const patterns = [
    /dailymotion\.com\/(?:video|embed\/video|hub)\/([A-Za-z0-9]+)/i,
    /dai\.ly\/([A-Za-z0-9]+)/i,
    /[?&](?:video|vid)=([A-Za-z0-9]+)/i,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return null;
}

function parseAttrList(body) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(body))) {
    attrs[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return attrs;
}

function parseMasterPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = parseAttrList(line.slice('#EXT-X-STREAM-INF:'.length));
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
    if (j >= lines.length) break;
    let url;
    try {
      url = new URL(lines[j].trim(), baseUrl).href;
    } catch {
      continue;
    }
    let width;
    let height;
    if (attrs.RESOLUTION) {
      const [w, h] = attrs.RESOLUTION.toLowerCase().split('x');
      width = Number.parseInt(w, 10) || undefined;
      height = Number.parseInt(h, 10) || undefined;
    }
    variants.push({
      url,
      kind: 'hls',
      bandwidth: attrs.BANDWIDTH ? Number.parseInt(attrs.BANDWIDTH, 10) : undefined,
      width,
      height,
      name: attrs.NAME || undefined,
      codecs: attrs.CODECS || undefined,
    });
    i = j;
  }
  return variants;
}

function pickThumbnail(meta, id) {
  const thumbs = meta.thumbnails || {};
  const sizes = Object.keys(thumbs)
    .map((k) => Number.parseInt(k, 10))
    .filter((n) => Number.isFinite(n) && thumbs[String(n)]);
  if (sizes.length) {
    sizes.sort((a, b) => b - a);
    const preferred = sizes.find((n) => n <= 1080) ?? sizes[sizes.length - 1];
    return thumbs[String(preferred)];
  }
  return `https://www.dailymotion.com/thumbnail/video/${encodeURIComponent(id)}`;
}

export default async function handler(req) {
  if (req.method !== 'GET') {
    return json({ error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  }

  const { searchParams } = new URL(req.url);
  const id = extractVideoId(searchParams.get('url') || '');
  if (!id) {
    return json(
      {
        error: 'invalid_url',
        message:
          'That does not look like a Dailymotion video link. Example: https://www.dailymotion.com/video/x8s5c1k',
      },
      400
    );
  }

  let metaRes;
  try {
    metaRes = await fetch(
      `https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(id)}`,
      { headers: { ...DM_HEADERS, Accept: 'application/json' } }
    );
  } catch {
    return json(
      { error: 'upstream_unreachable', message: 'Could not reach Dailymotion. Try again in a moment.' },
      502
    );
  }

  let meta;
  try {
    meta = await metaRes.json();
  } catch {
    return json({ error: 'bad_upstream', message: 'Unexpected response from Dailymotion.' }, 502);
  }

  if (!metaRes.ok || meta?.error) {
    const type = meta?.error?.type;
    if (type === 'not_found' || metaRes.status === 404) {
      return json(
        { error: 'not_found', message: 'Video not found. It may have been removed or the link is wrong.' },
        404
      );
    }
    if (type === 'geoblocked' || meta?.error?.error_data?.reason === 'geoblocked') {
      return json({ error: 'geoblocked', message: 'This video is not available right now.' }, 451);
    }
    return json(
      { error: 'unavailable', message: meta?.error?.message || 'This video is unavailable.' },
      422
    );
  }

  if (meta.protected_delivery) {
    return json(
      { error: 'protected', message: 'This video is DRM-protected and cannot be downloaded.' },
      422
    );
  }
  if (meta.is_password_protected) {
    return json({ error: 'password', message: 'This video is password-protected.' }, 422);
  }
  if (meta.private) {
    return json({ error: 'private', message: 'This video is private.' }, 422);
  }
  if (meta.mode === 'live' || meta.stream_type === 'live') {
    return json({ error: 'live', message: 'Live streams are not supported.' }, 422);
  }

  // Collect available stream entries from metadata.qualities.
  const entries = [];
  const seenEntryUrls = new Set();
  for (const value of Object.values(meta.qualities || {})) {
    const arr = Array.isArray(value) ? value : [value];
    for (const item of arr) {
      if (item && typeof item.url === 'string' && !seenEntryUrls.has(item.url)) {
        seenEntryUrls.add(item.url);
        entries.push(item);
      }
    }
  }

  if (!entries.length) {
    return json(
      { error: 'no_streams', message: 'No downloadable streams were found for this video.' },
      422
    );
  }

  const variants = [];
  const seenVariantUrls = new Set();
  const addVariant = (v) => {
    if (!v?.url || seenVariantUrls.has(v.url)) return;
    seenVariantUrls.add(v.url);
    variants.push(v);
  };

  for (const entry of entries) {
    const type = String(entry.type || '').toLowerCase();
    const isHls = type.includes('mpegurl') || /\.m3u8(?:$|[?#])/i.test(entry.url);
    const isMp4 = type.includes('mp4') || /\.mp4(?:$|[?#])/i.test(entry.url);

    if (isHls) {
      try {
        const masterText = await fetchManifestText(entry.url);
        if (!masterText) continue;
        const parsed = parseMasterPlaylist(masterText, entry.url);
        if (parsed.length) {
          for (const v of parsed) addVariant(v);
        } else if (masterText.includes('#EXTINF')) {
          // Already a media playlist rather than a master playlist.
          addVariant({ url: entry.url, kind: 'hls' });
        }
      } catch {
        /* skip this entry */
      }
    } else if (isMp4) {
      addVariant({
        url: entry.url,
        kind: 'mp4',
        height: Number.parseInt(entry.height, 10) || undefined,
      });
    }
  }

  if (!variants.length) {
    return json(
      { error: 'no_streams', message: 'No downloadable streams were found for this video.' },
      422
    );
  }

  // Highest quality first.
  variants.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));

  return json({
    id,
    title: meta.title || 'Dailymotion video',
    author: meta.owner?.screenname || meta.owner?.username || null,
    duration: meta.duration || null,
    thumbnail: pickThumbnail(meta, id),
    url: meta.url || `https://www.dailymotion.com/video/${id}`,
    variants,
  });
}
