// DailiDownload frontend
// Resolves a Dailymotion video, downloads HLS segments through the same-origin
// proxy, and streams them into a fragmented MP4 with mux.js. Segments are
// processed in order one at a time, so large videos are never held in memory.

const $ = (selector) => document.querySelector(selector);

const els = {
  form: $('#search-form'),
  input: $('#url-input'),
  resolveBtn: $('#resolve-btn'),
  resolveLabel: $('#resolve-label'),
  error: $('#error'),
  result: $('#result'),
  thumb: $('#thumb'),
  durationBadge: $('#duration-badge'),
  title: $('#video-title'),
  meta: $('#video-meta'),
  qualities: $('#qualities'),
  downloadBtn: $('#download-btn'),
  downloadLabel: $('#download-label'),
  progressPanel: $('#progress-panel'),
  progressStatus: $('#progress-status'),
  progressPercent: $('#progress-percent'),
  progressTrack: $('#progress-track'),
  progressFill: $('#progress-fill'),
  progressDetail: $('#progress-detail'),
  cancelBtn: $('#cancel-btn'),
  saveLink: $('#save-link'),
};

const state = {
  video: null,
  variantIndex: 0,
  busy: false,
  abort: null,
  phase: null, // 'download' | null
  lastDownloadUrl: null,
};

// Above this estimated size we ask for a save location and stream straight to
// disk (when the File System Access API is available) instead of buffering in
// browser memory.
const LARGE_FILE_BYTES = 256 * 1024 * 1024;
let muxJsPromise = null;

// ---------- Helpers ----------

function proxyUrl(url, ref) {
  const refParam = ref ? `&ref=${encodeURIComponent(ref)}` : '';
  return `/api/proxy?u=${encodeURIComponent(url)}${refParam}`;
}

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function estimateVariantBytes(video, variant) {
  if (Number.isFinite(variant?.size) && variant.size > 0) return variant.size;
  const duration = Number(video?.duration);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  if (!variant?.bandwidth) return null;
  return (variant.bandwidth / 8) * duration;
}

function mimeForFilename(filename) {
  if (filename.endsWith('.ts')) return 'video/mp2t';
  if (filename.endsWith('.webm')) return 'video/webm';
  if (filename.endsWith('.mov')) return 'video/quicktime';
  if (filename.endsWith('.mkv')) return 'video/x-matroska';
  return 'video/mp4';
}

function safeFilename(title) {
  const cleaned = String(title || '')
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'video';
}

function showError(message) {
  if (!message) {
    els.error.hidden = true;
    els.error.textContent = '';
    return;
  }
  els.error.textContent = message;
  els.error.hidden = false;
}

// ---------- Progress UI ----------

function setProgress(status, percent, detail = '', mode = 'active') {
  const clamped = Math.max(0, Math.min(100, percent));
  els.progressPanel.hidden = false;
  els.progressPanel.classList.toggle('active', mode === 'active');
  els.progressPanel.classList.toggle('done', mode === 'done');
  els.progressStatus.textContent = status;
  els.progressPercent.textContent = `${Math.round(clamped)}%`;
  els.progressFill.style.width = `${clamped}%`;
  els.progressTrack.setAttribute('aria-valuenow', String(Math.round(clamped)));
  els.progressDetail.textContent = detail || '';
}

function clearSaveLink() {
  els.saveLink.hidden = true;
  els.saveLink.removeAttribute('href');
  els.saveLink.removeAttribute('download');
  if (state.lastDownloadUrl) {
    URL.revokeObjectURL(state.lastDownloadUrl);
    state.lastDownloadUrl = null;
  }
}

function resetProgress() {
  els.progressPanel.hidden = true;
  els.progressPanel.classList.remove('active', 'done');
  els.progressFill.style.width = '0%';
  els.progressPercent.textContent = '0%';
  els.progressStatus.textContent = '';
  els.progressDetail.textContent = '';
  els.progressTrack.setAttribute('aria-valuenow', '0');
  clearSaveLink();
}

function setBusy(busy) {
  state.busy = busy;
  els.resolveBtn.disabled = busy;
  els.input.disabled = busy;
  els.resolveLabel.textContent = busy ? 'Working…' : 'Get video';
  els.downloadBtn.disabled = busy || !state.video;
  els.qualities.querySelectorAll('button').forEach((btn) => {
    btn.disabled = busy;
  });
  els.cancelBtn.hidden = !busy;
}

// ---------- Resolve ----------

async function apiResolve(input) {
  let res;
  try {
    res = await fetch(`/api/resolve?url=${encodeURIComponent(input)}`);
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    throw new Error(data?.message || `Could not look up that video (error ${res.status}).`);
  }
  if (!data || !Array.isArray(data.variants) || !data.variants.length) {
    throw new Error('No downloadable streams were found for that video.');
  }
  return data;
}

function variantChipParts(variant, index) {
  const subParts = [];
  if (variant.width && variant.height) subParts.push(`${variant.width}×${variant.height}`);
  if (variant.bandwidth) subParts.push(`${(variant.bandwidth / 1_000_000).toFixed(1)} Mbps`);
  if (Number.isFinite(variant.size) && variant.size > 0) subParts.push(formatBytes(variant.size));
  if (variant.kind === 'file' && !variant.height) {
    const label = (variant.ext || 'mp4').toUpperCase();
    return { main: label, sub: subParts.join(' · ') };
  }
  const main = variant.height ? `${variant.height}p` : variant.name ? `${variant.name}p` : `Source ${index + 1}`;
  return { main, sub: subParts.join(' · ') };
}

function selectVariant(index) {
  state.variantIndex = index;
  els.qualities.querySelectorAll('button').forEach((btn, i) => {
    btn.setAttribute('aria-checked', String(i === index));
    btn.tabIndex = i === index ? 0 : -1;
  });
  const variant = state.video?.variants[index];
  if (variant) {
    const ext = variant.kind === 'file' ? variant.ext || 'mp4' : 'mp4';
    const suffix = ext === 'mp4' ? 'MP4' : ext.toUpperCase();
    els.downloadLabel.textContent = variant.height
      ? `Download ${variant.height}p ${suffix}`
      : `Download ${suffix}`;
  }
}

function renderVideo(video) {
  state.video = video;
  state.variantIndex = 0;

  showError('');
  resetProgress();
  els.result.hidden = false;

  if (video.thumbnail) {
    els.thumb.src = proxyUrl(video.thumbnail, video.referer);
    els.thumb.hidden = false;
    els.thumb.alt = video.title ? `Thumbnail for ${video.title}` : 'Video thumbnail';
  } else {
    els.thumb.removeAttribute('src');
    els.thumb.hidden = true;
    els.thumb.alt = '';
  }

  const duration = formatDuration(video.duration);
  els.durationBadge.hidden = !duration;
  els.durationBadge.textContent = duration;

  els.title.textContent = video.title || 'Video';

  const metaParts = [];
  if (video.author) metaParts.push(video.author);
  if (video.duration) metaParts.push(formatDuration(video.duration));
  els.meta.textContent = metaParts.join(' · ');

  els.qualities.textContent = '';
  video.variants.forEach((variant, index) => {
    const { main, sub } = variantChipParts(variant, index);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(index === 0));
    btn.tabIndex = index === 0 ? 0 : -1;

    const mainEl = document.createElement('span');
    mainEl.className = 'chip-main';
    mainEl.textContent = main;
    btn.appendChild(mainEl);

    if (sub) {
      const subEl = document.createElement('span');
      subEl.className = 'chip-sub';
      subEl.textContent = sub;
      btn.appendChild(subEl);
    }

    btn.addEventListener('click', () => selectVariant(index));
    btn.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const count = video.variants.length;
      const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + count) % count;
      selectVariant(next);
      els.qualities.querySelectorAll('button')[next]?.focus();
    });

    els.qualities.appendChild(btn);
  });

  selectVariant(0);
  els.downloadBtn.disabled = state.busy;
}

// ---------- Networking ----------

function httpError(res) {
  let message = `Request failed (${res.status}).`;
  let retryable = false;
  if (res.status === 403 || res.status === 401) {
    message = 'The video host rejected the request — the stream link may have expired. Try resolving the video again.';
  } else if (res.status === 404) {
    message = 'A piece of this video could not be found on the video host.';
  } else if (res.status === 429 || res.status >= 500) {
    message = `The video host is busy (${res.status}). Retrying…`;
    retryable = true;
  } else {
    retryable = res.status >= 500;
  }
  const err = new Error(message);
  err.status = res.status;
  err.retryable = retryable;
  return err;
}

async function fetchBytes(url, signal, retries = 3) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal.aborted) throw abortError();
    try {
      const res = await fetch(url, { signal });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      throw httpError(res);
    } catch (err) {
      if (err?.name === 'AbortError' || signal.aborted) throw abortError();
      lastError = err;
      const retryable = err?.retryable !== false;
      if (attempt < retries && retryable) {
        await sleep(350 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastError || new Error('Request failed.');
}

async function streamUrlToSink(url, sink, signal, onProgress) {
  let res = null;
  let lastError = null;
  for (let attempt = 0; attempt <= 3; attempt++) {
    if (signal.aborted) throw abortError();
    try {
      res = await fetch(url, { signal });
      if (res.ok) break;
      const err = httpError(res);
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      res = null;
      throw err;
    } catch (err) {
      if (err?.name === 'AbortError' || signal.aborted) throw abortError();
      lastError = err;
      const retryable = err?.retryable !== false;
      if (attempt < 3 && retryable) {
        await sleep(350 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  if (!res) throw lastError || new Error('Request failed.');

  const contentLength = Number(res.headers.get('content-length')) || 0;
  let received = 0;

  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    await sink.write(bytes);
    received = bytes.byteLength;
    onProgress?.('Downloading video…', 94, formatBytes(received));
    return received;
  }

  const reader = res.body.getReader();
  try {
    for (;;) {
      if (signal.aborted) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        throw abortError();
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      await sink.write(value);
      received += value.byteLength;
      const pct = contentLength
        ? 2 + Math.min(1, received / contentLength) * 92
        : 50;
      onProgress?.('Downloading video…', pct, formatBytes(received));
    }
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    if (err?.name === 'AbortError' || signal.aborted) throw abortError();
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  return received;
}

function parseMediaPlaylist(text, baseUrl) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  // If this is actually a master playlist, follow the first variant.
  if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF'))) {
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      let j = i + 1;
      while (j < lines.length && lines[j].startsWith('#')) j++;
      if (j < lines.length) {
        return { masterUrl: new URL(lines[j], baseUrl).href };
      }
    }
  }

  let encrypted = false;
  let isVod = false;
  let duration = 0;
  let initSegment = null;
  const segments = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY') || line.startsWith('#EXT-X-SESSION-KEY')) {
      if (!/METHOD=NONE/i.test(line)) encrypted = true;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      isVod = true;
    } else if (line.startsWith('#EXTINF:')) {
      const seconds = Number.parseFloat(line.slice(8));
      if (Number.isFinite(seconds) && seconds > 0) duration += seconds;
    } else if (line.startsWith('#EXT-X-MAP')) {
      const match = line.match(/URI="([^"]+)"/);
      if (match) {
        try {
          initSegment = new URL(match[1], baseUrl).href;
        } catch {
          /* ignore */
        }
      }
    } else if (!line.startsWith('#')) {
      try {
        segments.push(new URL(line, baseUrl).href);
      } catch {
        /* ignore */
      }
    }
  }

  // fMP4 HLS (init segment + .m4s/.mp4 fragments) can be concatenated as-is
  // into a playable fragmented MP4, without needing a TS transmuxer.
  const isFmp4 =
    Boolean(initSegment) && !segments.some((url) => /\.ts(?:$|[?#])/i.test(url));

  return { encrypted, isVod, segments, duration, initSegment, isFmp4 };
}

async function loadPlaylist(url, signal, ref) {
  let current = url;
  for (let hop = 0; hop < 3; hop++) {
    const bytes = await fetchBytes(proxyUrl(current, ref), signal);
    const text = new TextDecoder().decode(bytes);
    const parsed = parseMediaPlaylist(text, current);
    if (parsed.masterUrl) {
      current = parsed.masterUrl;
      continue;
    }
    return parsed;
  }
  throw new Error('Could not load the video playlist.');
}

// Downloads segments with a bounded number of parallel requests, but yields
// them strictly in playlist order so they can be streamed to the output without
// ever holding the whole video in memory.
async function* downloadSegmentsOrdered(urls, parentSignal, onProgress, ref) {
  const total = urls.length;
  const concurrency = Math.min(6, total);
  const tasks = new Map();
  const local = new AbortController();
  const onParentAbort = () => local.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });

  let failure = null;
  let nextStart = 0;
  let nextYield = 0;
  let done = 0;
  let bytes = 0;

  const launch = (index) => {
    const task = fetchBytes(proxyUrl(urls[index], ref), local.signal, 3).then(
      (data) => ({ ok: true, data }),
      (error) => ({ ok: false, error })
    );
    tasks.set(index, task);
    task.then((result) => {
      if (!result.ok && !failure) {
        failure = result.error;
        local.abort();
      }
    });
  };

  try {
    while (nextStart < total && nextStart < concurrency) launch(nextStart++);

    while (nextYield < total) {
      if (parentSignal.aborted) throw abortError();
      if (failure) throw failure;

      const index = nextYield;
      const task = tasks.get(index);
      const result = await task;
      tasks.delete(index);

      if (parentSignal.aborted) throw abortError();
      if (failure) throw failure;
      if (!result.ok) throw result.error;

      if (nextStart < total) launch(nextStart++);

      nextYield++;
      done++;
      bytes += result.data.byteLength;
      onProgress({ done, total, bytes });
      yield result.data;
    }
  } finally {
    parentSignal.removeEventListener('abort', onParentAbort);
    if (!local.signal.aborted) local.abort();
    tasks.clear();
  }
}

// ---------- Streaming MP4 muxing (mux.js) ----------

function loadMuxJs() {
  if (window.muxjs?.mp4?.Transmuxer) return Promise.resolve(window.muxjs);
  if (!muxJsPromise) {
    muxJsPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/mux.min.js';
      script.async = true;
      script.onload = () => {
        if (window.muxjs?.mp4?.Transmuxer) resolve(window.muxjs);
        else reject(new Error('Could not initialize the MP4 muxer.'));
      };
      script.onerror = () => reject(new Error('Could not load the MP4 muxer.'));
      document.head.appendChild(script);
    }).catch((err) => {
      muxJsPromise = null;
      throw err;
    });
  }
  return muxJsPromise;
}

// mux.js emits an MSE-style init segment whose mvhd/tkhd/mdhd durations are
// 0xFFFFFFFF ("unknown"). Standalone players and browsers need a real duration
// to report/seek correctly, so patch in the playlist's total duration.
function patchInitSegmentDuration(initSegment, durationSeconds) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return initSegment;
  const bytes = new Uint8Array(initSegment);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const typeAt = (offset) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  const nodes = [];

  const walk = (start, end) => {
    let offset = start;
    while (offset + 8 <= end) {
      let size = view.getUint32(offset);
      const type = typeAt(offset + 4);
      let header = 8;
      if (size === 1 && offset + 16 <= end) {
        const big = view.getBigUint64(offset + 8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
        size = Number(big);
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header || offset + size > end) break;
      const payload = offset + header;
      if (type === 'moov' || type === 'trak' || type === 'mdia') {
        walk(payload, offset + size);
      } else if (type === 'mvhd' || type === 'tkhd' || type === 'mdhd') {
        nodes.push({ type, payload });
      }
      offset += size;
    }
  };
  walk(0, bytes.byteLength);

  const mvhd = nodes.find((node) => node.type === 'mvhd');
  const movieTimescale = mvhd
    ? view.getUint32(mvhd.payload + (bytes[mvhd.payload] === 1 ? 20 : 12))
    : 90000;
  const writeDuration = (node, timescale) => {
    if (bytes[node.payload] !== 0) return; // mux.js always writes version 0 boxes
    const ticks = Math.min(0xffffffff, Math.max(0, Math.round(durationSeconds * timescale)));
    const durationOffset = node.type === 'tkhd' ? 20 : 16;
    view.setUint32(node.payload + durationOffset, ticks);
  };

  for (const node of nodes) {
    if (node.type === 'mvhd' || node.type === 'tkhd') {
      writeDuration(node, movieTimescale);
    } else if (node.type === 'mdhd') {
      const timescale = view.getUint32(node.payload + (bytes[node.payload] === 1 ? 20 : 12));
      writeDuration(node, timescale);
    }
  }
  return bytes;
}

async function streamHlsToMp4(playlist, signal, sink, onProgress, ref) {
  const muxjs = await loadMuxJs();
  const transmuxer = new muxjs.mp4.Transmuxer({
    keepOriginalTimestamps: false,
    remux: true,
  });

  let pending = [];
  let initWritten = false;

  transmuxer.on('data', (segment) => {
    if (!initWritten && segment.initSegment?.byteLength) {
      pending.push(patchInitSegmentDuration(segment.initSegment, playlist.duration));
      initWritten = true;
    }
    if (segment.data?.byteLength) pending.push(segment.data);
  });

  let totalBytes = 0;

  for await (const data of downloadSegmentsOrdered(playlist.segments, signal, onProgress, ref)) {
    pending = [];
    transmuxer.push(data);
    transmuxer.flush();

    const chunks = pending;
    pending = [];
    for (const chunk of chunks) {
      await sink.write(chunk);
      totalBytes += chunk.byteLength;
    }
    if (signal.aborted) throw abortError();
  }

  if (totalBytes === 0) throw new Error('MP4 conversion produced an empty file.');
  return totalBytes;
}

async function streamHlsToTs(playlist, signal, sink, onProgress, ref) {
  let totalBytes = 0;
  for await (const data of downloadSegmentsOrdered(playlist.segments, signal, onProgress, ref)) {
    await sink.write(data);
    totalBytes += data.byteLength;
  }
  if (totalBytes === 0) throw new Error('No video data was downloaded.');
  return totalBytes;
}

async function streamFmp4ToSink(playlist, signal, sink, onProgress, ref) {
  let totalBytes = 0;
  if (playlist.initSegment) {
    const initBytes = await fetchBytes(proxyUrl(playlist.initSegment, ref), signal);
    await sink.write(initBytes);
    totalBytes += initBytes.byteLength;
  }
  for await (const data of downloadSegmentsOrdered(playlist.segments, signal, onProgress, ref)) {
    await sink.write(data);
    totalBytes += data.byteLength;
  }
  if (totalBytes === 0) throw new Error('No video data was downloaded.');
  return totalBytes;
}

// ---------- Output sinks ----------

function supportsStreamingSave() {
  return typeof window.showSaveFilePicker === 'function';
}

function createBlobSink(filename, mimeType) {
  const parts = [];
  let aborted = false;
  let closed = false;
  return {
    kind: 'blob',
    filename,
    async write(chunk) {
      if (aborted) throw abortError();
      const part = chunk instanceof Blob ? chunk : new Blob([chunk]);
      if (part.size) parts.push(part);
    },
    async close() {
      if (closed) return { filename, size: 0, direct: false };
      closed = true;
      const blob = new Blob(parts, { type: mimeType });
      parts.length = 0;
      saveBlob(blob, filename);
      return { filename, size: blob.size, blob, direct: false };
    },
    async abort() {
      aborted = true;
      closed = true;
      parts.length = 0;
    },
  };
}

async function createFileSink(filename, { preferStreaming = false } = {}) {
  const mimeType = mimeForFilename(filename);

  if (preferStreaming && supportsStreamingSave()) {
    try {
      const ext = filename.slice(filename.lastIndexOf('.'));
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [
          {
            description: ext === '.ts' ? 'MPEG-TS video' : `${ext.slice(1).toUpperCase()} video`,
            accept: { [mimeType]: [ext] },
          },
        ],
      });
      const writable = await handle.createWritable();
      const outName = handle.name || filename;
      let bytesWritten = 0;
      let aborted = false;
      let closed = false;

      return {
        kind: 'stream',
        filename: outName,
        async write(chunk) {
          if (aborted) throw abortError();
          await writable.write(chunk);
          bytesWritten += chunk?.byteLength ?? chunk?.size ?? 0;
        },
        async close() {
          if (!closed) {
            closed = true;
            await writable.close();
          }
          return { filename: outName, size: bytesWritten, direct: true };
        },
        async abort() {
          if (aborted || closed) return;
          aborted = true;
          closed = true;
          try {
            await writable.abort();
          } catch {
            /* ignore */
          }
        },
      };
    } catch (err) {
      if (err?.name === 'AbortError') throw abortError();
      // Picker blocked or not allowed here: fall back to a blob download.
    }
  }

  return createBlobSink(filename, mimeType);
}

// ---------- Download flow ----------

function saveBlob(blob, filename) {
  clearSaveLink();
  const url = URL.createObjectURL(blob);
  state.lastDownloadUrl = url;

  // Persistent manual link in case the browser blocks the automatic download.
  els.saveLink.href = url;
  els.saveLink.download = filename;
  const extMatch = filename.match(/\.([a-z0-9]{2,5})$/i);
  els.saveLink.textContent = `Save ${extMatch ? extMatch[1].toUpperCase() : 'file'}`;
  els.saveLink.hidden = false;

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function startDownload() {
  if (state.busy || !state.video) return;
  const variant = state.video.variants[state.variantIndex];
  if (!variant) return;

  showError('');
  state.abort = new AbortController();
  const signal = state.abort.signal;
  state.phase = 'download';
  clearSaveLink();
  setBusy(true);
  setProgress('Preparing…', 0);

  let sink = null;
  let sinkClosed = false;

  try {
    const baseName = safeFilename(state.video.title);
    const ref = state.video.referer || null;
    const isDirectFile = variant.kind === 'file' || variant.kind === 'mp4';
    const ext = isDirectFile ? variant.ext || 'mp4' : 'mp4';
    let filename = `${baseName}.${ext}`;
    let fallbackNote = '';

    const estimated = estimateVariantBytes(state.video, variant);
    const preferStreaming =
      supportsStreamingSave() && (estimated == null || estimated > LARGE_FILE_BYTES);
    sink = await createFileSink(filename, { preferStreaming });

    if (isDirectFile) {
      setProgress('Downloading video…', 2, '0 B');
      await streamUrlToSink(proxyUrl(variant.url, ref), sink, signal, (status, pct, detail) => {
        setProgress(status, pct, detail);
      });
    } else {
      setProgress('Loading playlist…', 1);
      const playlist = await loadPlaylist(variant.url, signal, ref);

      if (playlist.encrypted) {
        throw new Error('This video stream is encrypted (DRM) and cannot be downloaded.');
      }
      if (!playlist.segments.length) {
        throw new Error('No video segments were found for this quality.');
      }
      if (!playlist.isVod) {
        throw new Error('Live streams are not supported.');
      }

      const total = playlist.segments.length;
      setProgress(`Downloading 0 / ${total} parts…`, 2, '0 B');
      const segmentProgress = ({ done, total: count, bytes }) => {
        const pct = 2 + (done / count) * 90;
        setProgress(
          `Downloading & converting ${done} / ${count} parts…`,
          pct,
          `${formatBytes(bytes)} downloaded`
        );
      };

      if (playlist.isFmp4) {
        await streamFmp4ToSink(playlist, signal, sink, segmentProgress, ref);
      } else {
        try {
          await streamHlsToMp4(playlist, signal, sink, segmentProgress, ref);
        } catch (err) {
          if (err?.name === 'AbortError' || signal.aborted) throw err;
          if (sink.kind !== 'blob') throw err;
          console.warn('MP4 conversion failed, falling back to .ts', err);
          await sink.abort();
          sink = null;
          filename = `${baseName}.ts`;
          sink = await createFileSink(filename, { preferStreaming: false });
          await streamHlsToTs(playlist, signal, sink, segmentProgress, ref);
          fallbackNote = 'MP4 conversion failed — the file was saved as .ts (plays in VLC/mpv).';
        }
      }
    }

    setProgress('Finishing…', 97, filename);
    const result = await sink.close();
    sinkClosed = true;

    const sizeText = formatBytes(result.size);
    const detail = fallbackNote
      ? `${result.filename} · ${sizeText} — ${fallbackNote}`
      : `${result.filename} · ${sizeText}`;

    if (result.direct) {
      setProgress(`Saved ${result.filename}`, 100, detail, 'done');
    } else {
      setProgress(
        'Download ready — if it did not start, use the Save button',
        100,
        detail,
        'done'
      );
    }
  } catch (err) {
    if (!sinkClosed && sink) {
      try {
        await sink.abort();
      } catch {
        /* ignore */
      }
    }
    if (err?.name === 'AbortError' || signal.aborted) {
      resetProgress();
      showError('');
    } else {
      console.error(err);
      resetProgress();
      showError(err?.message || 'Something went wrong while downloading.');
    }
  } finally {
    state.phase = null;
    state.abort = null;
    setBusy(false);
  }
}

// ---------- Events ----------

els.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.busy) return;

  const input = els.input.value.trim();
  if (!input) return;

  showError('');
  resetProgress();
  els.result.hidden = true;
  state.video = null;
  els.downloadBtn.disabled = true;

  setBusy(true);
  els.cancelBtn.hidden = true;

  try {
    const video = await apiResolve(input);
    renderVideo(video);
  } catch (err) {
    console.error(err);
    showError(err?.message || 'Could not look up that video.');
  } finally {
    setBusy(false);
  }
});

els.downloadBtn.addEventListener('click', () => {
  startDownload();
});

els.cancelBtn.addEventListener('click', () => {
  if (state.phase === 'download') state.abort?.abort();
});

// Support /?url=... deep links
const initialUrl = new URLSearchParams(window.location.search).get('url');
if (initialUrl) {
  els.input.value = initialUrl;
  els.form.requestSubmit();
}
