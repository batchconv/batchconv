# BatchConv

**Batch-convert video, audio, PDFs and images in your browser. Nothing is uploaded.**

Live at [batchconv.com](https://batchconv.com).

BatchConv runs entirely client-side: the browser's built-in encoders (WebCodecs, via
Mediabunny) for MP4, MOV, MKV, WebM, M4A and Opus, FFmpeg (WebAssembly) for MP3, WAV, FLAC,
OGG, GIF and older input formats,
pdf.js and pdf-lib for PDFs, and the browser's canvas for images (with libheif for
HEIC photos). The page's
Content-Security-Policy blocks all network requests to other hosts, so files
can't leave the device.

- Hundreds of files at once, any mix of types, folders included
- No file size cap: media is read straight from disk
- Hardware-accelerated H.264 / VP9 encoding through the browser; multi-threaded "turbo" FFmpeg when the site is cross-origin isolated
- Results as individual downloads, one ZIP, or written straight into a folder (Chrome / Edge)

## Project layout

```
src/            site source: template.html, styles.css, app.js, pages.js (landing-page content), _headers
vendor/         third-party libraries and fonts, served as-is (see NOTICE.md)
licenses/       licence texts for the vendored components
build.js        generates the static site into dist/
serve.js        local dev server (builds first, then serves dist/ on http://localhost:5173)
```

## Develop

Requires Node.js 18 or newer. No npm dependencies.

```sh
node serve.js
```

Then open http://localhost:5173. The dev server sends the same security and
cross-origin isolation headers as production.

## Build and deploy

```sh
node build.js          # writes dist/ for https://batchconv.com
```

Deploy the `dist/` folder to any static host that reads a `_headers` file. batchconv.com runs on
Cloudflare Workers static assets (`wrangler.jsonc`, build command `node build.js`); other options:
(Cloudflare Pages, Netlify). The headers turn on cross-origin isolation, which the
multi-threaded engine needs; without them the site still works on the standard
engine. To build for another domain: `SITE_URL=https://example.com node build.js`.

## Add a landing page

Add an entry to `src/pages.js` (title, description, preset, copy and FAQ), then
rebuild. The page appears at `/<slug>/` and in the sitemap.

## Licence

BatchConv's own code is MIT-licensed (see `LICENSE`). Bundled components keep their
own licences; notably the FFmpeg engine is GPL (distributed under GPL-3.0). See
[NOTICE.md](NOTICE.md) for the full list and source links.
