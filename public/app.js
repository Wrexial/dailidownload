// DailiDownload frontend
// Resolves a Dailymotion video, downloads HLS segments through the same-origin
// proxy, and remuxes MPEG-TS -> MP4 in the browser with ffmpeg.wasm.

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
  phase: null, // 'download' | 'convert' | null
  ffmpeg: null,
  ffmpegPromise: null,
  lastDownloadUrl: null,
};

// ---------- Helpers ----------

function proxyUrl(url) {
  return `/api/proxy?u=${encodeURIComponent(url)}`;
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

function safeFilename(title) {
  const cleaned = String(title || '')
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'dailymotion-video';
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
  els.cancelBtn.hidden = !busy || state.phase === 'convert';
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
  if (variant.kind === 'mp4' && !variant.height) {
    return { main: 'MP4', sub: '' };
  }
  const main = variant.height ? `${variant.height}p` : variant.name ? `${variant.name}p` : `Source ${index + 1}`;
  const subParts = [];
  if (variant.width && variant.height) subParts.push(`${variant.width}×${variant.height}`);
  if (variant.bandwidth) subParts.push(`${(variant.bandwidth / 1_000_000).toFixed(1)} Mbps`);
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
    els.downloadLabel.textContent = variant.height ? `Download ${variant.height}p MP4` : 'Download MP4';
  }
}

function renderVideo(video) {
  state.video = video;
  state.variantIndex = 0;

  showError('');
  resetProgress();
  els.result.hidden = false;

  els.thumb.src = proxyUrl(video.thumbnail);
  els.thumb.alt = video.title ? `Thumbnail for ${video.title}` : 'Video thumbnail';

  const duration = formatDuration(video.duration);
  els.durationBadge.hidden = !duration;
  els.durationBadge.textContent = duration;

  els.title.textContent = video.title || 'Dailymotion video';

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

async function fetchBytes(url, signal, retries = 3) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal.aborted) throw abortError();
    try {
      const res = await fetch(url, { signal });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());

      let message = `Request failed (${res.status}).`;
      let retryable = false;
      if (res.status === 403 || res.status === 401) {
        message = 'Dailymotion rejected the request — the stream link may have expired. Try resolving the video again.';
      } else if (res.status === 404) {
        message = 'A piece of this video could not be found on Dailymotion’s CDN.';
      } else if (res.status === 429 || res.status >= 500) {
        message = `Dailymotion’s CDN is busy (${res.status}). Retrying…`;
        retryable = true;
      } else {
        retryable = res.status >= 500;
      }
      const err = new Error(message);
      err.status = res.status;
      err.retryable = retryable;
      throw err;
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
  const segments = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY')) {
      if (!/METHOD=NONE/i.test(line)) encrypted = true;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      isVod = true;
    } else if (line.startsWith('#EXT-X-MAP')) {
      const match = line.match(/URI="([^"]+)"/);
      if (match) segments.push(new URL(match[1], baseUrl).href);
    } else if (!line.startsWith('#')) {
      segments.push(new URL(line, baseUrl).href);
    }
  }

  return { encrypted, isVod, segments };
}

async function loadPlaylist(url, signal) {
  let current = url;
  for (let hop = 0; hop < 3; hop++) {
    const bytes = await fetchBytes(proxyUrl(current), signal);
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

async function downloadSegments(urls, parentSignal, onProgress) {
  const total = urls.length;
  const chunks = new Array(total);
  let nextIndex = 0;
  let done = 0;
  let bytes = 0;
  let failure = null;

  const local = new AbortController();
  const onParentAbort = () => local.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });

  const concurrency = Math.min(6, total);

  const worker = async () => {
    while (!failure) {
      if (local.signal.aborted) throw abortError();
      const index = nextIndex++;
      if (index >= total) return;
      try {
        const data = await fetchBytes(proxyUrl(urls[index]), local.signal, 3);
        chunks[index] = data;
        done++;
        bytes += data.byteLength;
        onProgress({ done, total, bytes });
      } catch (err) {
        if (!failure) {
          failure = err;
          local.abort();
        }
        throw err;
      }
    }
  };

  try {
    const workers = [];
    for (let i = 0; i < concurrency; i++) workers.push(worker());
    const results = await Promise.allSettled(workers);
    const rejected = results.find((r) => r.status === 'rejected');
    if (failure) throw failure;
    if (rejected) throw rejected.reason;
    return chunks;
  } finally {
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

function concatChunks(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  if (total > 1_500_000_000) {
    throw new Error('This video is too large to assemble in the browser (> 1.5 GB).');
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
    chunks[i] = null;
  }
  return out;
}

// ---------- ffmpeg.wasm remux ----------

function getFFmpeg() {
  if (state.ffmpeg) return Promise.resolve(state.ffmpeg);
  if (!state.ffmpegPromise) {
    state.ffmpegPromise = (async () => {
      const { FFmpeg } = await import('./vendor/ffmpeg/index.js');
      const ffmpeg = new FFmpeg();
      ffmpeg.on('log', ({ message }) => {
        if (message) console.debug('[ffmpeg]', message);
      });

      const coreURL = new URL('./vendor/ffmpeg-core/ffmpeg-core.js', import.meta.url).href;
      const wasmURL = new URL('./vendor/ffmpeg-core/ffmpeg-core.wasm', import.meta.url).href;
      await ffmpeg.load({ coreURL, wasmURL });

      state.ffmpeg = ffmpeg;
      return ffmpeg;
    })().catch((err) => {
      state.ffmpegPromise = null;
      throw err;
    });
  }
  return state.ffmpegPromise;
}

async function remuxToMp4(tsData, onStatus) {
  onStatus(state.ffmpeg ? 'Converting to MP4…' : 'Loading MP4 converter (one-time, ~31 MB)…');
  const ffmpeg = await getFFmpeg();
  onStatus('Converting to MP4…');

  const input = 'input.ts';
  const output = 'output.mp4';
  const cleanup = async () => {
    for (const file of [input, output]) {
      try {
        await ffmpeg.deleteFile(file);
      } catch {
        /* not there */
      }
    }
  };

  await cleanup();
  await ffmpeg.writeFile(input, tsData);

  try {
    let out = null;

    try {
      await ffmpeg.exec([
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        input,
        '-c',
        'copy',
        '-bsf:a',
        'aac_adtstoasc',
        '-movflags',
        '+faststart',
        output,
      ]);
      try {
        out = await ffmpeg.readFile(output);
      } catch {
        out = null;
      }
    } catch (err) {
      console.warn('ffmpeg remux attempt failed', err);
    }

    if (!out || !out.byteLength) {
      // Fall back to the most permissive remux.
      try {
        await ffmpeg.deleteFile(output);
      } catch {
        /* not there */
      }
      await ffmpeg.exec(['-hide_banner', '-loglevel', 'error', '-i', input, '-c', 'copy', output]);
      out = await ffmpeg.readFile(output);
    }

    if (!out || !out.byteLength) throw new Error('MP4 conversion produced an empty file.');
    return out;
  } finally {
    await cleanup();
  }
}

// ---------- Download flow ----------

function saveBlob(blob, filename) {
  clearSaveLink();
  const url = URL.createObjectURL(blob);
  state.lastDownloadUrl = url;

  // Persistent manual link in case the browser blocks the automatic download.
  els.saveLink.href = url;
  els.saveLink.download = filename;
  els.saveLink.textContent = `Save ${filename.endsWith('.mp4') ? 'MP4' : 'file'}`;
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

  try {
    let data = null;
    let extension = 'mp4';
    let fallbackNote = '';

    if (variant.kind === 'mp4') {
      setProgress('Downloading video…', 2);
      const bytes = await fetchBytes(proxyUrl(variant.url), signal, 3);
      data = bytes;
      setProgress('Finishing…', 95, `${formatBytes(bytes.byteLength)}`);
    } else {
      state.phase = 'download';
      setProgress('Loading playlist…', 1);
      const playlist = await loadPlaylist(variant.url, signal);

      if (playlist.encrypted) {
        throw new Error('This video stream is encrypted and cannot be downloaded.');
      }
      if (!playlist.segments.length) {
        throw new Error('No video segments were found for this quality.');
      }
      if (!playlist.isVod) {
        throw new Error('Live streams are not supported.');
      }

      const totalSegments = playlist.segments.length;
      setProgress(`Downloading 0 / ${totalSegments} parts…`, 2, '0 B');

      const chunks = await downloadSegments(playlist.segments, signal, ({ done, total, bytes }) => {
        const pct = 2 + (done / total) * 76;
        setProgress(
          `Downloading ${done} / ${total} parts…`,
          pct,
          `${formatBytes(bytes)} downloaded`
        );
      });

      setProgress('Assembling video…', 80, formatBytes(chunks.reduce((n, c) => n + c.byteLength, 0)));
      data = concatChunks(chunks);

      // MP4 conversion (convert stage cannot be cancelled cleanly)
      state.phase = 'convert';
      setBusy(true);
      setProgress('Converting to MP4…', 84, 'This is done locally in your browser.');

      try {
        data = await remuxToMp4(data, (statusText) => {
          setProgress(statusText, 84, 'This is done locally in your browser.');
        });
        setProgress('Converting to MP4…', 97, 'Finalizing…');
        extension = 'mp4';
      } catch (err) {
        console.warn('MP4 conversion failed, falling back to .ts', err);
        extension = 'ts';
        fallbackNote = 'MP4 conversion failed — the file was saved as .ts (plays in VLC/mpv).';
      }
    }

    const filename = `${safeFilename(state.video.title)}.${extension}`;
    setProgress('Saving file…', 99, filename);
    const blob = new Blob([data], {
      type: extension === 'mp4' ? 'video/mp4' : 'video/mp2t',
    });
    saveBlob(blob, filename);

    const sizeText = formatBytes(blob.size);
    setProgress(
      'Download ready — if it did not start, use the Save button',
      100,
      fallbackNote ? `${filename} · ${sizeText} — ${fallbackNote}` : `${filename} · ${sizeText}`,
      'done'
    );
  } catch (err) {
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
