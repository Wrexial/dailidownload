// Resolve a video page URL into downloadable stream variants.
// Supports Dailymotion (via its metadata API) and generic sites (by scanning
// the page/iframes for HLS playlists and direct video files).
// Runs as a Netlify Function v2 (Web Request/Response API).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, copyFileSync, chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { assertPublicUrl } from '../lib/url-safety.mjs';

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

// Some CDNs (notably Dailymotion's) reject Node's TLS fingerprint with 403,
// while curl gets through. We keep a bundled static Linux curl binary for
// production and fall back to the system curl in local development.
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
  const headers = {};
  for (const line of headerText.split(/\r?\n/)) {
    const m = line.match(/^HTTP\/\S+\s+(\d{3})/i);
    if (m) {
      status = Number(m[1]);
      continue;
    }
    const sep = line.indexOf(':');
    if (sep > 0) {
      headers[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim();
    }
  }
  return { status, body, headers };
}

async function curlFetch(url, bin, headers) {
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
  for (const [name, value] of Object.entries(headers || {})) {
    args.push('-H', `${name}: ${value}`);
  }
  args.push('-D', '-', url);
  const { stdout } = await execFileAsync(bin, args, {
    timeout: 25_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parseCurlOutput(stdout);
}

async function fetchViaCurl(url, headers) {
  const bins = await resolveCurlBinaries();
  if (!bins.length) return null;
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    let parsed;
    try {
      parsed = await assertPublicUrl(current);
    } catch {
      return null;
    }
    let result = null;
    for (const bin of bins) {
      try {
        result = await curlFetch(parsed.href, bin.path, headers);
        if (result.status) break;
      } catch {
        /* try the next binary */
      }
    }
    if (!result) return null;
    if (result.status >= 300 && result.status < 400) {
      const location = result.headers?.location;
      if (!location) return null;
      try {
        current = new URL(location, parsed.href).href;
      } catch {
        return null;
      }
      continue;
    }
    if (result.status === 200) return result.body;
    return null;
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

// ---------- URL classification ----------

const DAILYMOTION_HOST_RE = /(?:^|\.)dailymotion\.com$|(?:^|\.)dai\.ly$/i;
const YOUTUBE_HOST_RE =
  /(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com)$/i;

function isYoutubeUrl(u) {
  try {
    return YOUTUBE_HOST_RE.test(new URL(u).hostname);
  } catch {
    return /youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(String(u));
  }
}

function isDailymotionUrl(u) {
  try {
    return DAILYMOTION_HOST_RE.test(new URL(u).hostname);
  } catch {
    return /dailymotion\.com|dai\.ly/i.test(String(u));
  }
}

function extractDailymotionId(input) {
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

// ---------- Playlist parsing ----------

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

function playlistDuration(text) {
  let duration = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('#EXTINF:')) continue;
    const seconds = Number.parseFloat(line.slice(8));
    if (Number.isFinite(seconds) && seconds > 0) duration += seconds;
  }
  return duration || null;
}

// ---------- Generic page extraction ----------

const MEDIA_EXT_RE = /\.(m3u8|mp4|m4v|webm|mov|ogv|ogg|mkv)(?:$|[?#])/i;
const HLS_RE = /\.m3u8(?:$|[?#])/i;

function decodeText(html) {
  return html
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003[dD]/g, '=')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x2[fF];/g, '/')
    .replace(/&#x26;/g, '&');
}

function decodeAttr(value) {
  return decodeText(String(value || '')).trim();
}

function metaContent(html, names) {
  for (const name of names) {
    const re = new RegExp(
      `<meta[^>]+(?:property|name|itemprop)\\s*=\\s*["']${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`,
      'i'
    );
    const tag = html.match(re);
    if (!tag) continue;
    const content = tag[0].match(/content\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const value = content?.[1] ?? content?.[2];
    if (value) return decodeAttr(value);
  }
  return null;
}

function extractTitle(html) {
  return (
    metaContent(html, ['og:title', 'twitter:title']) ||
    (() => {
      const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      return m ? decodeAttr(m[1].replace(/\s+/g, ' ')) : null;
    })() ||
    null
  );
}

function isMediaUrl(parsed) {
  const full = parsed.pathname + parsed.search;
  return MEDIA_EXT_RE.test(parsed.pathname) || /\.m3u8/i.test(full);
}

function parseJsonLdVideos(html) {
  const videos = [];
  const re = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data = null;
    try {
      data = JSON.parse(m[1].trim());
    } catch {
      try {
        data = JSON.parse(decodeText(m[1]).trim());
      } catch {
        continue;
      }
    }
    const visit = (node, depth = 0) => {
      if (!node || depth > 6) return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth + 1);
        return;
      }
      if (typeof node !== 'object') return;
      const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
      const isVideo = types.some(
        (t) => typeof t === 'string' && /^(?:VideoObject|Video)$/i.test(t)
      );
      if (isVideo) videos.push(node);
      for (const key of ['@graph', 'video', 'associatedMedia', 'mainEntity', 'mainEntityOfPage', 'hasPart']) {
        if (node[key]) visit(node[key], depth + 1);
      }
    };
    visit(data);
  }
  return videos;
}

/**
 * Extract candidate media URLs from a page, split into:
 *  - strong: explicitly declared primary video sources (JSON-LD VideoObject,
 *    og:video/twitter:player:stream, <video>/<source> tags), in document order.
 *  - weak: anything that merely looks like a media URL somewhere in the page's
 *    HTML/JS (can include previews, ads and related clips).
 */
function extractFromPage(html, pageUrl) {
  const decoded = decodeText(html);
  const strong = [];
  const weak = [];
  const pages = [];
  const strongSet = new Set();

  const normalize = (raw) => {
    if (!raw) return null;
    const value = decodeAttr(raw).replace(/^["']|["']$/g, '');
    if (!value || value.length > 4000) return null;
    if (/^(?:data|javascript|blob|mailto):/i.test(value)) return null;
    let resolved;
    try {
      resolved = new URL(value, pageUrl);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(resolved.protocol)) return null;
    if (isYoutubeUrl(resolved.href)) return null;
    if (isDailymotionUrl(resolved.href)) return null; // handled by the dedicated extractor
    return resolved;
  };

  const addStrong = (raw) => {
    const parsed = normalize(raw);
    if (!parsed) return;
    if (isMediaUrl(parsed)) {
      if (!strongSet.has(parsed.href)) {
        strongSet.add(parsed.href);
        strong.push(parsed.href);
      }
    } else if (!pages.includes(parsed.href)) {
      // e.g. og:video pointing at an embedded player page.
      pages.push(parsed.href);
    }
  };

  const addWeak = (raw) => {
    const parsed = normalize(raw);
    if (!parsed || !isMediaUrl(parsed)) return;
    if (strongSet.has(parsed.href)) return;
    if (!weak.includes(parsed.href)) weak.push(parsed.href);
  };

  // 1. JSON-LD VideoObject contentUrl/embedUrl (most explicit signal).
  for (const video of parseJsonLdVideos(html)) {
    if (typeof video.contentUrl === 'string') addStrong(video.contentUrl);
    if (typeof video.embedUrl === 'string') addStrong(video.embedUrl);
  }

  // 2. Open Graph / Twitter player metadata.
  for (const prop of ['og:video:secure_url', 'og:video:url', 'og:video', 'twitter:player:stream']) {
    const value = metaContent(html, [prop]);
    if (value) addStrong(value);
  }

  // 3. <video> element src and <source> children, in document order.
  const tagRe = /<video\b[^>]*>/gi;
  let tag;
  while ((tag = tagRe.exec(html))) {
    const selfSrc = tag[0].match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (selfSrc) addStrong(selfSrc[1] ?? selfSrc[2]);
    // Collect <source> tags until the closing </video>.
    const after = html.slice(tagRe.lastIndex);
    const closeIdx = after.search(/<\/video\s*>/i);
    const body = closeIdx >= 0 ? after.slice(0, closeIdx) : after.slice(0, 4000);
    const sourceRe = /<source\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let source;
    while ((source = sourceRe.exec(body))) {
      addStrong(source[1] ?? source[2]);
    }
  }
  // 4. Weak scan: absolute URLs anywhere in HTML/JS.
  const absRe = /https?:\/\/[^\s"'<>\\`]+/gi;
  let m;
  while ((m = absRe.exec(decoded))) {
    addWeak(m[0].replace(/[),.;]+$/, ''));
  }

  // Quoted/relative URLs with media extensions.
  const relRe =
    /(?:"|'|=)([^"'\s<>]*?(?:\.m3u8|\.mp4|\.m4v|\.webm|\.mov|\.ogv)(?:\?[^"'\s<>]*)?)(?="|'|$)/gi;
  while ((m = relRe.exec(decoded))) {
    addWeak(m[1]);
  }

  // Common player config fields.
  const cfgRe =
    /["'](?:file|src|url|hls|video_url|videoUrl|contentUrl)["']\s*:\s*["']([^"']+)["']/gi;
  while ((m = cfgRe.exec(decoded))) {
    addWeak(m[1]);
  }

  // 5. Embedded player pages (iframes + og:video player URLs).
  const iframes = extractIframes(html, pageUrl);
  for (const frame of iframes) {
    if (!pages.includes(frame)) pages.push(frame);
  }

  return { strong, weak, pages: pages.slice(0, 4) };
}

function extractIframes(html, pageUrl) {
  const urls = [];
  const seen = new Set();
  const re = /<iframe[^>]+src\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let m;
  while ((m = re.exec(decodeText(html)))) {
    const raw = decodeAttr(m[1] ?? m[2]);
    if (!raw) continue;
    let url;
    try {
      url = new URL(raw, pageUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol)) continue;
    if (isYoutubeUrl(url.href) || isDailymotionUrl(url.href)) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    urls.push(url.href);
    if (urls.length >= 3) break;
  }
  return urls;
}

function headerSetsFor(pageUrl) {
  const sets = [];
  try {
    const origin = new URL(pageUrl).origin;
    sets.push({ Referer: pageUrl, Origin: origin });
    sets.push({ Referer: pageUrl });
  } catch {
    /* ignore */
  }
  sets.push({});
  return sets;
}

async function fetchTextSafe(url, pageUrl) {
  const headerSets = headerSetsFor(pageUrl);
  for (const headers of headerSets) {
    let current;
    try {
      current = await assertPublicUrl(url);
    } catch {
      return null;
    }
    for (let hop = 0; hop < 4; hop++) {
      let res;
      try {
        res = await fetch(current.href, {
          headers: { 'User-Agent': UA, Accept: '*/*', ...headers },
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        break;
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        if (!location) break;
        let next;
        try {
          next = await assertPublicUrl(new URL(location, current.href).href);
        } catch {
          return null;
        }
        current = next;
        continue;
      }
      if (res.ok) {
        try {
          return await res.text();
        } catch {
          break;
        }
      }
      break;
    }
  }
  // Curl fallback for hosts that reject Node's TLS fingerprint.
  for (const headers of headerSets) {
    const text = await fetchViaCurl(url, headers);
    if (text) return text;
  }
  return null;
}

async function fetchHtmlSafe(url) {
  let current = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    await assertPublicUrl(current.href);
    let res;
    try {
      res = await fetch(current.href, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!location) return null;
      const next = new URL(location, current);
      await assertPublicUrl(next.href);
      current = next;
      continue;
    }
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    // If the URL points straight at a media file, surface it as a candidate
    // without downloading the whole file.
    if (
      (MEDIA_EXT_RE.test(current.pathname) && !/html|xml/i.test(contentType)) ||
      /^(?:video|audio)\/|octet-stream/i.test(contentType)
    ) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      return { finalUrl: current.href, html: '', direct: true, contentType };
    }
    const text = await res.text();
    return { finalUrl: current.href, html: text };
  }
  return null;
}

async function safeFetch(url, { method = 'GET', headers = {}, timeout = 12_000 } = {}) {
  let current;
  try {
    current = await assertPublicUrl(url);
  } catch {
    return null;
  }
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try {
      res = await fetch(current.href, {
        method,
        headers: { 'User-Agent': UA, ...headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!location) return res;
      try {
        current = await assertPublicUrl(new URL(location, current.href).href);
      } catch {
        return null;
      }
      continue;
    }
    return res;
  }
  return null;
}

function classifyContentType(contentType) {
  const type = String(contentType || '').toLowerCase();
  if (!type) return 'unknown';
  if (/^(?:video|audio)\//.test(type) || /octet-stream|binary\//.test(type)) return 'media';
  if (/mpegurl/.test(type)) return 'hls';
  if (/html|json|image\/|text\/|javascript|css|xml/.test(type)) return 'other';
  return 'unknown';
}

/**
 * Lightweight HEAD + Range probe to verify a direct media URL and get its size.
 * Returns { ok, size, contentType }. When the server cannot be probed we keep
 * the candidate (ok: true) rather than dropping a potentially valid stream.
 */
async function probeMedia(url, referer) {
  const headers = { Accept: '*/*' };
  if (referer) headers.Referer = referer;

  let size = 0;
  let contentType = '';

  const head = await safeFetch(url, { method: 'HEAD', headers, timeout: 8000 });
  if (head) {
    contentType = head.headers.get('content-type') || '';
    size = Number(head.headers.get('content-length')) || 0;
    try {
      await head.body?.cancel();
    } catch {
      /* ignore */
    }
    if (head.ok) {
      const kind = classifyContentType(contentType);
      if (kind === 'other') return { ok: false, size: 0, contentType };
      if (kind === 'media' || kind === 'hls') return { ok: true, size, contentType };
      if (size > 0) return { ok: true, size, contentType };
    }
  }

  // Range GET fallback (many CDNs reject HEAD).
  const res = await safeFetch(url, {
    headers: { ...headers, Range: 'bytes=0-1023' },
    timeout: 10_000,
  });
  if (!res) return { ok: true, size, contentType };
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { ok: true, size, contentType };
  }

  contentType = res.headers.get('content-type') || contentType;
  const range = res.headers.get('content-range') || '';
  const total = range.match(/\/(\d+)\s*$/)?.[1];
  if (total) size = Number(total);
  else if (!size) size = Number(res.headers.get('content-length')) || 0;

  // Sniff the first bytes if the content type is inconclusive (some servers
  // serve a 200 HTML error page for missing files).
  let sniff = '';
  try {
    if (res.body) {
      const reader = res.body.getReader();
      const first = await reader.read();
      if (first?.value?.byteLength) {
        sniff = new TextDecoder('utf-8', { fatal: false })
          .decode(first.value.subarray(0, 512))
          .trim()
          .toLowerCase();
      }
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }

  const kind = classifyContentType(contentType);
  if (kind === 'other') return { ok: false, size: 0, contentType };
  if (kind === 'unknown') {
    if (/^<(?:!doctype|html|head|body|\?xml)/.test(sniff) || sniff.includes('<html')) {
      return { ok: false, size: 0, contentType };
    }
  }
  return { ok: true, size, contentType };
}

function ageSort(a, b) {
  return (
    (b.height || 0) - (a.height || 0) ||
    (b.size || 0) - (a.size || 0) ||
    (b.bandwidth || 0) - (a.bandwidth || 0)
  );
}

function parseIsoDuration(value) {
  if (typeof value !== 'string') return null;
  const m = value
    .trim()
    .match(/^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m) return null;
  const [, d, h, min, sec] = m.map((x) => (x ? Number.parseFloat(x) : 0));
  const total = (d || 0) * 86400 + (h || 0) * 3600 + (min || 0) * 60 + (sec || 0);
  return total > 0 ? total : null;
}

async function resolveGeneric(inputUrl) {
  let startUrl;
  try {
    startUrl = await assertPublicUrl(inputUrl);
  } catch {
    return json(
      { error: 'invalid_url', message: 'That does not look like a valid public video link.' },
      400
    );
  }
  if (startUrl.protocol !== 'https:' && startUrl.protocol !== 'http:') {
    return json({ error: 'invalid_url', message: 'Only http(s) links are supported.' }, 400);
  }

  const page = await fetchHtmlSafe(startUrl.href);
  if (!page) {
    return json(
      { error: 'upstream_unreachable', message: 'Could not load that page. Check the link and try again.' },
      502
    );
  }

  const referer = page.finalUrl || startUrl.href;

  // Build an ordered candidate list, preferring explicitly declared primary
  // video sources over generic page-wide URL matches. We try tiers in order
  // and stop at the first tier that yields playable streams.
  const tiers = []; // array of { urls: string[], referer: string }

  if (page.direct) {
    tiers.push({ urls: [page.finalUrl], referer });
  } else {
    const extracted = extractFromPage(page.html, page.finalUrl);
    if (extracted.strong.length) {
      tiers.push({ urls: extracted.strong, referer });
    }

    // Look inside embedded player pages/iframes (one level deep).
    const frameTiers = [];
    for (const frameUrl of extracted.pages) {
      let framePage;
      try {
        framePage = await fetchHtmlSafe(frameUrl);
      } catch {
        continue;
      }
      if (!framePage?.html) continue;
      const frameExtract = extractFromPage(framePage.html, framePage.finalUrl);
      const frameReferer = framePage.finalUrl || frameUrl;
      if (frameExtract.strong.length) {
        frameTiers.push({ urls: frameExtract.strong, referer: frameReferer });
      } else if (frameExtract.weak.length) {
        frameTiers.push({ urls: frameExtract.weak, referer: frameReferer });
      }
    }
    tiers.push(...frameTiers.slice(0, 2));

    // Last resort: anything that looks like a media URL in the page source,
    // filtered/probed below so ads & images don't get through.
    if (extracted.weak.length) {
      tiers.push({ urls: extracted.weak, referer });
    }
  }

  if (!tiers.length) {
    return json(
      {
        error: 'no_streams',
        message:
          'No downloadable video streams were found on that page. It may use a player format this site cannot extract, or require sign-in.',
      },
      422
    );
  }

  const variants = [];
  const seenVariantUrls = new Set();
  const addVariant = (v, variantReferer) => {
    if (!v?.url || seenVariantUrls.has(v.url)) return;
    seenVariantUrls.add(v.url);
    v.referer = variantReferer;
    variants.push(v);
  };

  for (const tier of tiers) {
    const tierVariants = [];
    const seenTierUrls = new Set();
    const addTierVariant = (v) => {
      if (!v?.url || seenTierUrls.has(v.url) || seenVariantUrls.has(v.url)) return;
      seenTierUrls.add(v.url);
      v.referer = tier.referer;
      tierVariants.push(v);
    };

    const uniqueUrls = [...new Set(tier.urls)].slice(0, 12);
    // Probe direct files in parallel, keep input order for result building.
    const probes = await Promise.all(
      uniqueUrls.map(async (candidate) => {
        let parsed;
        try {
          parsed = await assertPublicUrl(candidate);
        } catch {
          return null;
        }
        const isHls = /\.m3u8/i.test(parsed.pathname + parsed.search);
        if (isHls) return { parsed, isHls: true };
        return { parsed, isHls: false, probe: await probeMedia(parsed.href, tier.referer) };
      })
    );

    for (const item of probes) {
      if (!item) continue;
      const { parsed, isHls } = item;
      if (isHls) {
        const text = await fetchTextSafe(parsed.href, tier.referer);
        if (!text || !text.includes('#EXTM3U')) continue;
        const masterVariants = parseMasterPlaylist(text, parsed.href);
        if (masterVariants.length) {
          for (const v of masterVariants) addTierVariant(v);
        } else if (text.includes('#EXTINF')) {
          addTierVariant({
            url: parsed.href,
            kind: 'hls',
            duration: playlistDuration(text) || undefined,
          });
        }
        continue;
      }
      const probe = item.probe;
      if (!probe || !probe.ok) continue;
      const extMatch = parsed.pathname.match(/\.(mp4|m4v|webm|mov|ogv|ogg|mkv)$/i);
      if (!extMatch) continue;
      const ext = extMatch[1].toLowerCase();
      addTierVariant({
        url: parsed.href,
        kind: 'file',
        ext,
        height: guessHeight(parsed.href),
        size: probe.size || undefined,
      });
    }

    if (tierVariants.length) {
      tierVariants.sort(ageSort);
      for (const v of tierVariants) addVariant(v, tier.referer);
      break; // use the most specific tier that works
    }
  }

  if (!variants.length) {
    return json(
      { error: 'no_streams', message: 'No downloadable streams were found for this video.' },
      422
    );
  }

  variants.sort(ageSort);

  const html = page.html || '';
  const jsonLdVideo = parseJsonLdVideos(html)[0] || null;
  const ldTitle = typeof jsonLdVideo?.name === 'string' ? jsonLdVideo.name : null;
  const ldThumbRaw =
    typeof jsonLdVideo?.thumbnailUrl === 'string'
      ? jsonLdVideo.thumbnailUrl
      : Array.isArray(jsonLdVideo?.thumbnailUrl)
        ? jsonLdVideo.thumbnailUrl[0]
        : null;
  const title = extractTitle(html) || ldTitle || guessTitleFromUrl(startUrl.href);
  const thumbnail = metaContent(html, [
    'og:image',
    'twitter:image',
    'thumbnailUrl',
    'image',
  ]) || ldThumbRaw;
  let resolvedThumb = null;
  if (thumbnail) {
    try {
      resolvedThumb = new URL(thumbnail, referer).href;
    } catch {
      resolvedThumb = null;
    }
  }
  const durationRaw =
    metaContent(html, ['og:video:duration', 'video:duration', 'duration']) ||
    html.match(/"duration"\s*:\s*"?(\d+(?:\.\d+)?)"?/i)?.[1] ||
    null;
  let duration = Number.parseFloat(durationRaw);
  if (!Number.isFinite(duration) || duration <= 0) {
    duration = parseIsoDuration(jsonLdVideo?.duration) || NaN;
  }
  const ldAuthor =
    typeof jsonLdVideo?.author === 'string'
      ? jsonLdVideo.author
      : typeof jsonLdVideo?.author?.name === 'string'
        ? jsonLdVideo.author.name
        : null;
  const author = metaContent(html, ['author', 'og:site_name', 'twitter:site']) || ldAuthor;

  return json({
    id: null,
    title,
    author: author || null,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    thumbnail: resolvedThumb,
    url: startUrl.href,
    referer,
    variants,
  });
}

function guessHeight(url) {
  const match = String(url).match(/(?:^|[^0-9])(2160|1440|1080|720|480|360|240)p?(?:[^0-9]|$)/i);
  if (!match) return undefined;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : undefined;
}

function guessTitleFromUrl(url) {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(last)
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim() || u.hostname;
  } catch {
    return 'Video';
  }
}

// ---------- Dailymotion ----------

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

async function resolveDailymotion(id) {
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
    v.referer = 'https://www.dailymotion.com/';
    variants.push(v);
  };

  const fetchManifest = async (url) => {
    // Dailymotion's manifest host only accepts the specific header sets.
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
    const text = await fetchTextSafe(url, 'https://www.dailymotion.com/');
    return text && text.includes('#EXTM3U') ? text : null;
  };

  for (const entry of entries) {
    const type = String(entry.type || '').toLowerCase();
    const isHls = type.includes('mpegurl') || /\.m3u8(?:$|[?#])/i.test(entry.url);
    const isMp4 = type.includes('mp4') || /\.mp4(?:$|[?#])/i.test(entry.url);

    if (isHls) {
      try {
        const masterText = await fetchManifest(entry.url);
        if (!masterText) continue;
        const parsed = parseMasterPlaylist(masterText, entry.url);
        if (parsed.length) {
          for (const v of parsed) addVariant(v);
        } else if (masterText.includes('#EXTINF')) {
          addVariant({ url: entry.url, kind: 'hls' });
        }
      } catch {
        /* skip this entry */
      }
    } else if (isMp4) {
      addVariant({
        url: entry.url,
        kind: 'file',
        ext: 'mp4',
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

  variants.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));

  return json({
    id,
    title: meta.title || 'Dailymotion video',
    author: meta.owner?.screenname || meta.owner?.username || null,
    duration: meta.duration || null,
    thumbnail: pickThumbnail(meta, id),
    url: meta.url || `https://www.dailymotion.com/video/${id}`,
    referer: 'https://www.dailymotion.com/',
    variants,
  });
}

// ---------- Handler ----------

export default async function handler(req) {
  if (req.method !== 'GET') {
    return json({ error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  }

  const { searchParams } = new URL(req.url);
  const rawInput = (searchParams.get('url') || '').trim();
  if (!rawInput) {
    return json({ error: 'invalid_url', message: 'Paste a video link first.' }, 400);
  }

  if (isYoutubeUrl(rawInput)) {
    return json(
      { error: 'unsupported', message: 'YouTube links are not supported.' },
      422
    );
  }

  const dmId = isDailymotionUrl(rawInput) || /^x[A-Za-z0-9]{4,}$/i.test(rawInput)
    ? extractDailymotionId(rawInput)
    : null;
  if (dmId) {
    return resolveDailymotion(dmId);
  }

  // Try treating the input as a URL.
  let inputForGeneric = rawInput;
  if (!/^https?:\/\//i.test(inputForGeneric)) {
    // Maybe the user pasted a bare URL without a scheme.
    if (/^[\w.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(inputForGeneric)) {
      inputForGeneric = `https://${inputForGeneric}`;
    } else {
      return json(
        {
          error: 'invalid_url',
          message:
            'That does not look like a video link. Paste a link to a video page (e.g. a Dailymotion, Vimeo, or news site video page).',
        },
        400
      );
    }
  }

  return resolveGeneric(inputForGeneric);
}
