# VideoDownload

An ad-free video downloader for Dailymotion, Vimeo and most websites that stream video (HTML5/HLS). Paste a video link, pick a quality, and save the video as an MP4 (or original file). No ads, no popups, no trackers, no accounts. YouTube is intentionally not supported.

Live site: https://dailidownload.netlify.app

## How it works

- **Static frontend** (`public/`) — plain HTML/CSS/JS, no framework or build step.
- **`/api/resolve`** (`netlify/functions/resolve.mjs`) — resolves a video page to its stream variants:
  - **Dailymotion links** use Dailymotion's metadata API. Dailymotion's manifest host rejects Node's TLS fingerprint, so the master playlist is fetched with curl: a bundled static Linux curl binary (`netlify/bin/curl-linux-x86_64`, from [stunnel/static-curl](https://github.com/stunnel/static-curl) 8.24.0) in production, or the system curl during local dev.
  - **Any other site** is fetched server-side and scanned for the primary video source: JSON-LD `VideoObject`, Open Graph/Twitter video tags, `<video>`/`<source>` elements, HLS playlists (`.m3u8`), direct video files (`.mp4`, `.webm`, `.mov`, …) and player config URLs. Embedded iframes are checked one level deep if needed. Candidates are probed (HEAD/Range request) to verify content type and get file size, so HTML error pages, images and tiny ads are filtered out and the largest/primary file is ordered first. Only if no primary source is found does it fall back to scanning the whole page for media URLs. YouTube links are rejected.
- **`/api/proxy`** (`netlify/functions/proxy.mjs`) — same-origin proxy for playlists, segments, direct video files and thumbnails. CDNs rarely send CORS headers, so the browser fetches through this function. Any public `http(s)` URL is allowed; private/loopback hosts are blocked (with DNS checks on every request and redirect hop) to prevent SSRF. An optional `ref` parameter sets the `Referer`/`Origin` for hotlink-protected hosts. Large media responses are streamed.
- **Streaming MP4 muxing in the browser** —
  - **TS HLS** segments are downloaded in order with bounded concurrency and transmuxed incrementally into fragmented MP4 using [mux.js](https://github.com/videojs/mux.js) (`public/vendor/mux.min.js`, ~116 KB). This is a lossless container remux and keeps memory usage flat, so videos larger than 1.5 GB work.
  - **fMP4 HLS** (init segment + `.m4s`/`.mp4` fragments) is concatenated directly into a fragmented MP4 without remuxing.
  - **Direct video files** are streamed straight to the output.
- **Disk streaming for large files** — when a video is estimated to be over 256 MB and the browser supports the File System Access API (desktop Chromium), the app asks where to save and streams the MP4 straight to disk instead of buffering it in memory. Other browsers fall back to building the download from Blob parts, which is also disk-backed by the browser for large files.

## Local development

```bash
netlify dev
```

Then open the printed URL (usually http://localhost:8888).

## Deploy

```bash
netlify deploy --prod
```

Or connect the GitHub repo in the Netlify UI (publish directory `public`, functions directory `netlify/functions`, no build command needed).

## Notes

- Only public, non-DRM, non-live, unencrypted videos are supported. DRM-protected streams (e.g. most Vimeo player-config streams, Netflix, etc.) and sites that require sign-in or use proprietary/encrypted players cannot be downloaded.
- YouTube is not supported.
- Only download content you own or have permission to save. This project is not affiliated with any video host.
