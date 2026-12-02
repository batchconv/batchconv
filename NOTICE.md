# Third-party notices

BatchConv ships the following third-party components in `vendor/`. Each keeps its
own licence; full texts are in [`licenses/`](licenses) and on the live site at
`/licenses/`.

| Component | Version | Licence | Files | Source |
|---|---|---|---|---|
| FFmpeg engine, single-threaded (ffmpeg.wasm `@ffmpeg/core`) | 0.12.6 | GPL-2.0-or-later, distributed here under GPL-3.0 | `vendor/ffmpeg/ffmpeg-core.*` | https://github.com/ffmpegwasm/ffmpeg.wasm |
| FFmpeg engine, multi-threaded (ffmpeg.wasm `@ffmpeg/core-mt`) | 0.12.10 | GPL-2.0-or-later, distributed here under GPL-3.0 | `vendor/ffmpeg-mt/*` | https://github.com/ffmpegwasm/ffmpeg.wasm |
| ffmpeg.wasm JavaScript wrapper (`@ffmpeg/ffmpeg`) | 0.12.10 | MIT | `vendor/ffmpeg/ffmpeg.js`, `814.ffmpeg.js` | https://github.com/ffmpegwasm/ffmpeg.wasm |
| Mediabunny | 1.66.5 | MPL-2.0 | `vendor/mediabunny/mediabunny.min.mjs` | https://github.com/Vanilagy/mediabunny |
| heic-to (libheif + libde265, WebAssembly) | 1.6.7 | LGPL-3.0 | `vendor/heic-to/heic-to.js` (unmodified, CSP build) | https://github.com/hoppergee/heic-to |
| pdf.js (`pdfjs-dist`) | 4.10.38 | Apache-2.0 | `vendor/pdfjs/*` | https://github.com/mozilla/pdf.js |
| pdf-lib | 1.17.1 | MIT | `vendor/pdf-lib.min.js` | https://github.com/Hopding/pdf-lib |
| JSZip | 3.10.1 | MIT (dual MIT / GPL-3.0, used under MIT) | `vendor/jszip.min.js` | https://github.com/Stuk/jszip |
| Bricolage Grotesque | variable, latin | SIL OFL 1.1 | `vendor/fonts/bricolage-*` | https://github.com/ateliertriay/bricolage |
| JetBrains Mono | variable, latin | SIL OFL 1.1 | `vendor/fonts/jetbrains-mono-*` | https://github.com/JetBrains/JetBrainsMono |

## About the FFmpeg engine (GPL)

The FFmpeg WebAssembly builds were compiled with `--enable-gpl` and include GPL
libraries such as x264 and x265, so the engine files are licensed under the GNU
General Public License, version 2 or later. BatchConv distributes them under
**GPL version 3** (`licenses/GPL-3.0.txt`), which the "or later" clause allows and
which is compatible with pdf.js's Apache-2.0 licence.

**Corresponding source:** the ffmpeg.wasm repository linked above contains the
Dockerfiles and build scripts that pin the exact FFmpeg and library versions in
each release (tags for `@ffmpeg/core` 0.12.6 and `@ffmpeg/core-mt` 0.12.10).
Upstream FFmpeg source is at https://ffmpeg.org/download.html.

## How the FFmpeg engine is used

BatchConv calls FFmpeg only to write royalty-free formats (MP3, WAV, FLAC, OGG,
GIF) and to decode older formats the browser can't read into a royalty-free
intermediate (VP8 video, PCM audio). All H.264, AAC, VP9 and Opus output is produced by
the browser's built-in encoders through WebCodecs. The x264, x265 and AAC encoders
are still present inside the vendored FFmpeg build but are never invoked; a
stripped build without them is planned.

## Local modification

None. The vendored files are byte-for-byte copies of the npm packages listed
above, installed with npm's integrity checks.

At build time, `ffmpeg-core.wasm` (both engines) is split into two halves
(`.part1`, `.part2`) because the host limits single files to 25 MB. The browser
joins them back byte-for-byte before loading, so the engine that runs is identical
to the npm package. The unsplit originals are in `vendor/`.
