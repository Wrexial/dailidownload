# DailiDownload

An ad-free Dailymotion video downloader. Paste a Dailymotion link, pick a quality, and save the video as an MP4. No ads, no popups, no trackers, no accounts.

Live site: https://dailidownload.netlify.app

## How it works

- **Static frontend** (`public/`) — plain HTML/CSS/JS, no framework or build step.
- **`/api/resolve`** (`netlify/functions/resolve.mjs`) — resolves a Dailymotion URL/ID server-side to its stream variants (the Dailymotion metadata/CDN endpoints block browser CORS). Dailymotion's manifest host rejects Node's TLS fingerprint, so the master playlist is fetched with curl: a bundled static Linux curl binary (`netlify/bin/curl-linux-x86_64`, from [stunnel/static-curl](https://github.com/stunnel/static-curl) 8.24.0) in production, or the system curl during local dev.
- **`/api/proxy`** (`netlify/functions/proxy.mjs`) — allowlisted proxy for Dailymotion playlists, HLS segments and thumbnails. Only `*.dailymotion.com`, `*.dmcdn.net` and `*.dmcdn.com` over HTTPS are allowed.
- **MP4 conversion in the browser** — Dailymotion serves MPEG-TS HLS segments. The app downloads the segments, joins them, and remuxes TS → MP4 with a self-hosted [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) core (`public/vendor/`). Conversion is a stream copy (`-c copy`), so it is fast and lossless. The ~31 MB WASM core is cached by the browser after first use.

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

- Only public, non-DRM, non-live Dailymotion videos are supported.
- Only download content you own or have permission to save. This project is not affiliated with Dailymotion.
