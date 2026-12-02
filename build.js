// Builds the static site into ./dist
//   node build.js                     (builds for https://batchconv.com)
//   SITE_URL=https://staging.example node build.js   (to build for another domain)
// Deploy the dist/ folder as-is (Netlify, Cloudflare Pages, any static host that reads _headers).
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'dist');
const DEFAULT_SITE = 'https://batchconv.com';
const SITE = (process.env.SITE_URL || DEFAULT_SITE).replace(/\/+$/, '');
// Public source repository. Linking it from every page is how the site meets the GPL's
// "offer the source" requirement for the bundled FFmpeg engine.
const REPO_URL = 'https://github.com/batchconv/batchconv';

// Third-party components shipped in vendor/. Shown on /licenses/ and in NOTICE.md.
const COMPONENTS = [
  { name: 'FFmpeg engine, single-threaded (ffmpeg.wasm @ffmpeg/core)', version: '0.12.6', licence: 'GPL-2.0-or-later, distributed here under GPL-3.0', text: 'GPL-3.0.txt',
    includes: 'FFmpeg, x264, x265, libvpx, LAME, libvorbis, libopus, libtheora, zlib and others, compiled with --enable-gpl. BatchConv uses it only to write MP3, WAV, FLAC, OGG and GIF and to read older formats; it never calls the x264, x265 or AAC encoders in this build. H.264, AAC, VP9 and Opus output comes from the browser’s own encoders.',
    source: 'https://github.com/ffmpegwasm/ffmpeg.wasm', files: 'vendor/ffmpeg/ffmpeg-core.js, ffmpeg-core.wasm' },
  { name: 'FFmpeg engine, multi-threaded (ffmpeg.wasm @ffmpeg/core-mt)', version: '0.12.10', licence: 'GPL-2.0-or-later, distributed here under GPL-3.0', text: 'GPL-3.0.txt',
    includes: 'Same libraries as above, built with thread support',
    source: 'https://github.com/ffmpegwasm/ffmpeg.wasm', files: 'vendor/ffmpeg-mt/*' },
  { name: 'ffmpeg.wasm JavaScript wrapper (@ffmpeg/ffmpeg)', version: '0.12.10', licence: 'MIT', text: null,
    source: 'https://github.com/ffmpegwasm/ffmpeg.wasm', files: 'vendor/ffmpeg/ffmpeg.js, 814.ffmpeg.js' },
  { name: 'Mediabunny', version: '1.66.5', licence: 'MPL-2.0', text: 'MPL-2.0-mediabunny.txt',
    includes: 'Reads and writes media files and drives the browser’s built-in encoders and decoders (WebCodecs)',
    source: 'https://github.com/Vanilagy/mediabunny', files: 'vendor/mediabunny/mediabunny.min.mjs' },
  { name: 'heic-to (libheif and libde265 compiled to WebAssembly)', version: '1.6.7', licence: 'LGPL-3.0', text: 'LGPL-3.0-heic-to.txt',
    includes: 'libheif and the libde265 HEVC decoder, used only to read HEIC/HEIF photos in browsers that can’t open them natively. Served as an unmodified, separate file, so it can be replaced with your own build.',
    source: 'https://github.com/hoppergee/heic-to', files: 'vendor/heic-to/heic-to.js' },
  { name: 'pdf.js (pdfjs-dist)', version: '4.10.38', licence: 'Apache-2.0', text: 'Apache-2.0-pdfjs.txt',
    source: 'https://github.com/mozilla/pdf.js', files: 'vendor/pdfjs/*' },
  { name: 'pdf-lib', version: '1.17.1', licence: 'MIT', text: 'MIT-pdf-lib.txt',
    source: 'https://github.com/Hopding/pdf-lib', files: 'vendor/pdf-lib.min.js' },
  { name: 'JSZip', version: '3.10.1', licence: 'MIT (dual-licensed MIT or GPL-3.0; used under MIT)', text: 'MIT-or-GPL-3.0-jszip.txt',
    source: 'https://github.com/Stuk/jszip', files: 'vendor/jszip.min.js' },
  { name: 'Bricolage Grotesque font', version: 'variable, latin', licence: 'SIL Open Font License 1.1', text: 'OFL-1.1-bricolage-grotesque.txt',
    source: 'https://github.com/ateliertriay/bricolage', files: 'vendor/fonts/bricolage-grotesque-*.woff2' },
  { name: 'JetBrains Mono font', version: 'variable, latin', licence: 'SIL Open Font License 1.1', text: 'OFL-1.1-jetbrains-mono.txt',
    source: 'https://github.com/JetBrains/JetBrainsMono', files: 'vendor/fonts/jetbrains-mono-*.woff2' },
];

function build() {
  delete require.cache[require.resolve('./src/pages.js')];
  const pages = require('./src/pages.js');
  const sharedFaq = pages.sharedFaq;
  const template = fs.readFileSync(path.join(SRC, 'template.html'), 'utf8');
  const today = new Date().toISOString().slice(0, 10);

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const strip = (html) => String(html).replace(/<[^>]+>/g, '');
  const jsonForScript = (o) => JSON.stringify(o).replace(/</g, '\\u003c');
  const url = (slug) => SITE + (slug ? '/' + slug + '/' : '/');
  const bySlug = Object.fromEntries(pages.map((p) => [p.slug, p]));

  // ---------- shared blocks ----------
  const stats = `<dl class="stats" aria-live="polite">
          <div><dt>Files</dt><dd id="stat-files">0</dd></div>
          <div><dt>In</dt><dd id="stat-size">—</dd></div>
          <div><dt>Done</dt><dd id="stat-done">0</dd></div>
          <div><dt>Out</dt><dd id="stat-out">—</dd></div>
          <div><dt>Uploaded</dt><dd class="zero" title="Files never leave this tab">0 B</dd></div>
        </dl>`;
  const CATS = [['video', 'Video'], ['audio', 'Audio'], ['pdf', 'PDF'], ['image', 'Images'], ['files', 'Files']];
  const toolsGrid = (current) => `<div class="tools">${CATS.map(([c, label]) => `
      <section class="cat-${c}"><h3>${label}</h3><ul>${pages.filter((p) => p.cat === c).map((p) =>
        `<li><a href="/${p.slug}/"${p.slug === current ? ' aria-current="page"' : ''}>${esc(p.name)}</a></li>`).join('')}</ul></section>`).join('')}
    </div>`;
  const why = `<div class="why">
      <div><span class="big">0 B</span><h3>Uploaded, ever</h3><p>Files are processed by your own computer inside this tab. The page is blocked from contacting any server, so nothing can leak.</p></div>
      <div><span class="big">No cap</span><h3>On size or count</h3><p>Hundreds of files, multi-gigabyte videos: there are no artificial limits, sign-ups or paywalls.</p></div>
      <div><span class="big">1 ZIP</span><h3>Or straight to a folder</h3><p>Grab every result in one download, or let BatchConv write them into a folder you choose as each one finishes.</p></div>
    </div>`;
  const faqBlock = (faq) => `<div class="faq">${faq.map(([q, a]) => `
      <details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}
    </div>`;
  const faqLd = (faq) => ({ '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) });
  const appLd = (name, description, pageUrl) => ({
    '@type': 'WebApplication', name, url: pageUrl, description,
    applicationCategory: 'MultimediaApplication', operatingSystem: 'Any (runs in a web browser)', browserRequirements: 'Requires JavaScript and WebAssembly',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  });
  const topbar = `<div class="topbar"><a class="brand" href="/" aria-label="BatchConv home">Batch<span class="box">Conv</span></a><span class="seal">Runs in this tab · 0 uploads</span><nav><a href="/#tools">All tools</a></nav></div>`;

  function render(vars) {
    vars = { repoUrl: REPO_URL, ...vars };
    return template.replace(/\{\{(\w+)\}\}/g, (m, k) => {
      if (!(k in vars)) throw new Error('Template variable missing: ' + k);
      return vars[k];
    });
  }

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  // ---------- home ----------
  const homeFaq = [
    ['What can BatchConv convert?', 'Video (MP4, MOV, MKV, WebM, AVI and more), audio (MP3, WAV, FLAC, M4A, OGG, Opus), PDFs (compress, merge, split, to images) and images (JPG, PNG, WebP, HEIC, to PDF), all in one batch. It can also trim, rotate and mute videos, join audio files, resize and watermark images, remove photo metadata and rename files in bulk.'],
    ...sharedFaq,
  ];
  const homeDesc = 'Batch convert video, audio, PDFs and images in your browser. Free, no uploads, no file size limits. MOV to MP4, WAV to MP3, compress PDF and more.';
  fs.writeFileSync(path.join(OUT, 'index.html'), render({
    title: 'BatchConv: Free Batch File Converter, No Uploads, No Limits',
    ogTitle: 'BatchConv: batch convert files without uploading them',
    description: esc(homeDesc),
    canonical: url(''),
    focus: '', preset: '{}', lock: '',
    hopperTitle: 'Drop the whole pile in.',
    hopperSub: 'Files or entire folders, in any mix. BatchConv sorts them by type and sends each to the right station below.',
    jsonld: jsonForScript({ '@context': 'https://schema.org', '@graph': [appLd('BatchConv', homeDesc, url('')), faqLd(homeFaq)] }),
    header: `  <header class="mast">
    <div class="mast-top"><span>BatchConv · local conversion unit</span><span class="seal">Runs in this tab · 0 uploads</span></div>
    <div class="mast-body">
      <h1 class="word">Batch<span class="box">Conv</span><span class="sr-only">: batch file converter</span></h1>
      <div>
        <p class="lede">Convert whole piles of video, audio, PDFs and images at once. <em>Nothing is uploaded and nothing is capped.</em></p>
        ${stats}
      </div>
    </div>
  </header>`,
    content: `    <section id="tools"><h2>Popular conversions</h2>${toolsGrid(null)}</section>
    <section><h2>Why BatchConv</h2>${why}</section>
    <section><h2>Questions</h2>${faqBlock(homeFaq)}</section>`,
  }));

  // ---------- landing pages ----------
  const HOW_TO = {
    'video-to-gif': 'How to convert MP4 to GIF',
    'video-converter': 'How to convert videos in bulk',
    'movie-converter': 'How to convert movies to MP4',
    'audio-converter': 'How to convert audio files in bulk',
    'image-converter': 'How to convert images in bulk',
    'compress-images': 'How to compress images in bulk',
    'compress-video': 'How to compress videos in bulk',
    'video-to-mp3': 'How to convert MP4 to MP3',
    'compress-pdf': 'How to compress PDFs in bulk',
    'merge-pdf': 'How to merge PDF files',
    'split-pdf': 'How to split a PDF into pages',
    'png-to-webp': 'How to convert images to WebP',
    'jpg-to-pdf': 'How to turn images into a PDF',
    'resize-images': 'How to resize images in bulk',
    'trim-video': 'How to trim videos in bulk',
    'mute-video': 'How to remove the sound from videos',
    'rotate-video': 'How to rotate videos in bulk',
    'trim-audio': 'How to cut MP3 and audio files',
    'merge-mp3': 'How to join MP3 files into one',
    'remove-exif': 'How to remove metadata from photos',
    'watermark-images': 'How to watermark photos in bulk',
    'bulk-rename': 'How to rename many files at once',
  };
  for (const p of pages) {
    const faq = [...p.faq, ...sharedFaq];
    const pageUrl = url(p.slug);
    const dir = path.join(OUT, p.slug);
    fs.mkdirSync(dir, { recursive: true });
    const related = (p.related || []).filter((s) => bySlug[s]).map((s) => `<a href="/${s}/">${esc(bySlug[s].name)}</a>`).join('');
    fs.writeFileSync(path.join(dir, 'index.html'), render({
      title: esc(p.title),
      ogTitle: esc(p.name + ' converter: batch, free, no uploads'),
      description: esc(p.desc),
      canonical: pageUrl,
      focus: p.focus,
      lock: p.lock === false ? 'off' : '',
      preset: esc(JSON.stringify(p.preset || {})),
      hopperTitle: esc(p.hopper),
      hopperSub: esc(p.hopperSub || 'Files or whole folders. Anything else you add is sorted to its own station, so mixed batches work too.'),
      jsonld: jsonForScript({ '@context': 'https://schema.org', '@graph': [
        appLd('BatchConv ' + p.name + ' converter', p.desc, pageUrl),
        faqLd(faq),
        { '@type': 'BreadcrumbList', itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'BatchConv', item: url('') },
          { '@type': 'ListItem', position: 2, name: p.name, item: pageUrl },
        ] },
      ] }),
      header: `  <header class="mast">
    ${topbar}
    <div class="mast-body landing">
      <div>
        <p class="eyebrow"><b>${esc(p.from)}</b><span class="arrow">→</span><b>${esc(p.to)}</b> · batch · free · private</p>
        <h1 class="page-h1">${p.h1}</h1>
      </div>
      <div>
        <p class="lede">${esc(p.lede)}</p>
        ${stats}
      </div>
    </div>
  </header>`,
      content: `    <section><h2>${esc(HOW_TO[p.slug] || 'How to convert ' + p.from + ' to ' + p.to + ' in bulk')}</h2>
      <ol class="steps">${p.steps.map(([a, b]) => `<li><strong>${esc(a)}</strong><span>${esc(b)}</span></li>`).join('')}</ol>
    </section>
    <section><h2>Good to know</h2><div class="prose">${p.about.map((t) => `<p>${t}</p>`).join('')}</div></section>
    <section><h2>Why BatchConv</h2>${why}</section>
    <section><h2>${esc(p.name)}: questions</h2>${faqBlock(faq)}</section>
    ${related ? `<section><h2>Related tools</h2><div class="related">${related}</div></section>` : ''}
    <section id="tools"><h2>All tools</h2>${toolsGrid(p.slug)}</section>`,
    }));
  }

  // ---------- static files ----------
  fs.copyFileSync(path.join(SRC, 'app.js'), path.join(OUT, 'app.js'));
  fs.copyFileSync(path.join(SRC, 'styles.css'), path.join(OUT, 'styles.css'));
  fs.copyFileSync(path.join(SRC, '_headers'), path.join(OUT, '_headers'));
  fs.cpSync(path.join(ROOT, 'vendor'), path.join(OUT, 'vendor'), { recursive: true });
  // Cloudflare Pages rejects files over 25 MiB, so the two FFmpeg engines are served as two halves
  // that app.js joins back byte-for-byte. The copies in vendor/ stay untouched.
  for (const rel of ['vendor/ffmpeg/ffmpeg-core.wasm', 'vendor/ffmpeg-mt/ffmpeg-core.wasm']) {
    const file = path.join(OUT, rel), buf = fs.readFileSync(file), half = Math.ceil(buf.length / 2);
    fs.writeFileSync(file + '.part1', buf.subarray(0, half));
    fs.writeFileSync(file + '.part2', buf.subarray(half));
    fs.unlinkSync(file);
  }
  fs.writeFileSync(path.join(OUT, 'favicon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="12" fill="#ff4a1c" transform="rotate(-4 32 32)"/>' +
    '<rect x="16" y="18" width="32" height="7" rx="3.5" fill="#fff8f0"/><rect x="16" y="29" width="24" height="7" rx="3.5" fill="#fff8f0"/><rect x="16" y="40" width="32" height="7" rx="3.5" fill="#fff8f0"/></svg>\n');
  fs.writeFileSync(path.join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);
  fs.writeFileSync(path.join(OUT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[url(''), ...pages.map((p) => url(p.slug)), url('licenses')].map((u) => `  <url><loc>${u}</loc><lastmod>${today}</lastmod></url>`).join('\n')}
</urlset>
`);
  fs.writeFileSync(path.join(OUT, '404.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found | BatchConv</title><meta name="robots" content="noindex"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/styles.css"></head>
<body><div class="wrap">${topbar}<div style="padding:80px 0"><p class="eyebrow"><b>404</b></p><h1 class="page-h1">This page <span class="hl">isn’t here</span>.</h1>
<p class="lede" style="margin-top:18px">Try one of the converters below.</p></div>${toolsGrid(null)}</div></body></html>
`);

  // ---------- licences ----------
  fs.cpSync(path.join(ROOT, 'licenses'), path.join(OUT, 'licenses'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'licenses', 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Licences and source code | BatchConv</title><meta name="description" content="Open-source licences for BatchConv and the components it ships, with links to all source code.">
<link rel="canonical" href="${url('licenses')}"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/styles.css"></head>
<body><div class="wrap">${topbar}
<div style="padding:48px 0 8px"><p class="eyebrow"><b>Open source</b></p><h1 class="page-h1">Licences and <span class="hl">source code</span>.</h1></div>
<div class="content" style="margin-top:32px">
<section class="prose">
  <p>BatchConv is open source. The complete source code for this website, including the exact library files it serves, is at <a href="${REPO_URL}">${REPO_URL.replace('https://', '')}</a>.</p>
  <p>BatchConv’s own code is released under the <a href="/licenses/MIT-batchconv.txt">MIT licence</a>. The website as a whole also ships the components below under their own licences. The video engine is FFmpeg built with GPL components (such as the x264 and x265 encoders), so it is licensed under the <a href="/licenses/GPL-3.0.txt">GNU General Public License</a>, version 2 or later; it is distributed here under version 3.</p>
  <p>You can get the corresponding source code for every GPL component from the links below, at no cost. The ffmpeg.wasm repository contains the build scripts that pin the exact version of FFmpeg and each library compiled into the engine.</p>
</section>
<section><h2>Components</h2><div class="faq">${COMPONENTS.map((c) => `
  <details open><summary>${esc(c.name)} <span style="font:500 13px var(--mono);color:var(--ink-2)">v${esc(c.version)}</span></summary>
  <p><strong>Licence:</strong> ${esc(c.licence)}${c.text ? ` · <a href="/licenses/${c.text}">full text</a>` : ''}<br>
  ${c.includes ? `<strong>Includes:</strong> ${esc(c.includes)}<br>` : ''}<strong>Files:</strong> <code>${esc(c.files)}</code><br>
  <strong>Source:</strong> <a href="${c.source}">${esc(c.source.replace('https://', ''))}</a></p></details>`).join('')}
</div></section>
</div>
<footer><span>BatchConv</span><span><a href="/">Home</a> · <a href="${REPO_URL}">Source code</a></span></footer>
</div></body></html>
`);
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(OUT, 'licenses', 'MIT-batchconv.txt'));

  console.log('build: ' + (pages.length + 2) + ' pages written to dist/');
}

module.exports = build;
module.exports.COMPONENTS = COMPONENTS;
module.exports.REPO_URL = REPO_URL;
if (require.main === module) build();
