'use strict';
// All libraries are self-hosted in ./vendor (installed via npm with integrity checks), so the
// page never loads code from third parties. The Content-Security-Policy in index.html blocks
// any network request to other hosts, which enforces "files never leave this device".
// Absolute from the site root, so landing pages in sub-folders (/mov-to-mp4/) load the same files.
const abs = (p) => new URL('/' + p, location.origin).href;
const LIB = {
  ffmpeg: '/vendor/ffmpeg/ffmpeg.js',
  ffWorker: abs('vendor/ffmpeg/814.ffmpeg.js'),
  coreJs: abs('vendor/ffmpeg/ffmpeg-core.js'),
  // The engines are split in two at build time (Cloudflare Pages caps files at 25 MB) and
  // joined back byte-for-byte here.
  coreWasm: [abs('vendor/ffmpeg/ffmpeg-core.wasm.part1'), abs('vendor/ffmpeg/ffmpeg-core.wasm.part2')],
  coreMtJs: abs('vendor/ffmpeg-mt/ffmpeg-core.js'),
  coreMtWasm: [abs('vendor/ffmpeg-mt/ffmpeg-core.wasm.part1'), abs('vendor/ffmpeg-mt/ffmpeg-core.wasm.part2')],
  coreMtWorker: abs('vendor/ffmpeg-mt/ffmpeg-core.worker.js'),
  mediabunny: abs('vendor/mediabunny/mediabunny.min.mjs'),
  pdfjs: abs('vendor/pdfjs/pdf.min.mjs'),
  pdfjsWorker: abs('vendor/pdfjs/pdf.worker.min.mjs'),
  pdflib: '/vendor/pdf-lib.min.js',
  jszip: '/vendor/jszip.min.js',
  // libheif (LGPL) for iPhone HEIC photos, in its no-eval build. Loaded only when a HEIC file needs it.
  heic: abs('vendor/heic-to/heic-to.js'),
};
const MAX_IMAGE_PIXELS = 50e6;   // larger images are scaled down so a huge file can't exhaust memory
const MAX_PAGE_PIXELS = 16e6;    // same idea for rendered PDF pages
// The multi-threaded ("turbo") engine needs SharedArrayBuffer, which browsers only allow when the
// site is cross-origin isolated (COOP + COEP headers). Its memory is fixed at 1 GB per job, so big
// files use the standard single-threaded engine, whose memory can grow.
const CORES = navigator.hardwareConcurrency || 4;
const CAN_TURBO = self.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined';
const TURBO_MAX_INPUT = 700 * 1024 * 1024;
const TURBO_THREADS = 4;
let forceEngine = null; // 'mt' | 'st' | null, for testing and benchmarking

const $ = (id) => document.getElementById(id);
const AUDIO_EXT = ['mp3','wav','flac','m4a','aac','ogg','oga','opus','wma','aiff','aif','amr','ac3','alac','mka'];
const VIDEO_EXT = ['mp4','m4v','mkv','mov','webm','avi','wmv','flv','mpg','mpeg','ts','mts','m2ts','3gp','ogv','vob','f4v','asf','rm','rmvb','divx'];
const IMAGE_EXT = ['jpg','jpeg','png','webp','gif','bmp','avif','svg','ico','heic','heif','tif','tiff','jfif'];

// ---------- state ----------
let items = [];
let batchOutputs = [];
let nextId = 1;
let running = false, stopRequested = false;
let dirHandle = null;
const usedNames = new Set();

// ---------- helpers ----------
const extOf = (n) => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1).toLowerCase() : ''; };
const baseOf = (n) => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(0, i) : n; };
const withSuffix = (name, k) => baseOf(name) + ' (' + k + ')' + (extOf(name) ? '.' + extOf(name) : '');
function fmtSize(b) {
  if (b < 1024) return b + ' B';
  const u = ['KB','MB','GB','TB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return b.toFixed(b < 10 ? 1 : 0) + ' ' + u[i];
}
function uniqueName(name) {
  let n = name, k = 2;
  while (usedNames.has(n.toLowerCase())) n = withSuffix(name, k++);
  usedNames.add(n.toLowerCase());
  return n;
}
const scripts = {};
function loadScript(src) {
  if (!scripts[src]) scripts[src] = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => { delete scripts[src]; rej(new Error('Could not load ' + src)); };
    document.head.appendChild(s);
  });
  return scripts[src];
}
// Downloads one file, or several parts in parallel joined in order, into a blob: URL.
async function fetchBlobURL(urls, type, onProg) {
  urls = [].concat(urls);
  const responses = await Promise.all(urls.map((u) => fetch(u)));
  responses.forEach((r, i) => { if (!r.ok) throw new Error('Download failed: ' + urls[i]); });
  const lengths = responses.map((r) => +r.headers.get('content-length') || 0);
  const total = lengths.every(Boolean) ? lengths.reduce((a, b) => a + b, 0) : 0;
  let got = 0;
  const parts = await Promise.all(responses.map(async (res) => {
    const reader = res.body.getReader(); const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      if (onProg) onProg(got, total);
    }
    return new Blob(chunks);
  }));
  return URL.createObjectURL(new Blob(parts, { type }));
}
function classify(file) {
  const e = extOf(file.name), t = file.type || '';
  // The bulk-rename page takes every kind of file and only renames it.
  if (document.body.dataset.focus === 'file') return { kind: 'file', sub: 'file' };
  if (t === 'application/pdf' || e === 'pdf') return { kind: 'pdf', sub: 'pdf' };
  if (t.startsWith('image/') || IMAGE_EXT.includes(e)) return { kind: 'image', sub: 'image' };
  if (t.startsWith('audio/') || AUDIO_EXT.includes(e)) return { kind: 'media', sub: 'audio' };
  if (t.startsWith('video/') || VIDEO_EXT.includes(e)) return { kind: 'media', sub: 'video' };
  return null;
}
const setEngine = (msg) => { $('engine').textContent = msg || 'Ready.'; };

// ---------- adding files ----------
function addFiles(files) {
  let skipped = 0;
  for (const f of files) {
    const c = classify(f);
    if (!c) { skipped++; continue; }
    items.push({ id: nextId++, file: f, kind: c.kind, sub: c.sub, status: 'queued', progress: 0, outputs: [], error: null });
  }
  renderList();
  if (skipped) setEngine(skipped + ' file' + (skipped > 1 ? 's' : '') + ' skipped (unsupported type).');
}
async function readEntry(entry, out) {
  if (entry.isFile) {
    await new Promise((res) => entry.file((f) => { out.push(f); res(); }, res));
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
      if (!batch.length) break;
      for (const e of batch) await readEntry(e, out);
    }
  }
}
const hopper = $('drop');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const dtItems = [...(e.dataTransfer.items || [])];
  const entries = dtItems.map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) {
    const out = [];
    for (const en of entries) await readEntry(en, out);
    addFiles(out);
  } else addFiles([...e.dataTransfer.files]);
});
$('pickFiles').onclick = () => $('fileInput').click();
$('pickFolder').onclick = () => $('folderInput').click();
hopper.addEventListener('click', (e) => { if (e.target === hopper || e.target.closest('.hopper-art, .hopper-title')) $('fileInput').click(); });
$('fileInput').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
$('folderInput').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };

// ---------- settings UI ----------
function bindRange(id, fmt) { const el = $(id), v = $(id + '-v'); const f = () => v.textContent = fmt(+el.value); el.addEventListener('input', f); f(); }
bindRange('m-crf', (v) => v <= 21 ? 'High · ' + v : v <= 28 ? 'Good · ' + v : 'Small · ' + v);
bindRange('p-q', (v) => v + '%');
bindRange('i-q', (v) => v + '%');

// Turn a <select> into a row of chips. The select stays the source of truth.
function chipify(id) {
  const sel = $(id);
  const wrap = document.createElement('div'); wrap.className = 'chips'; wrap.setAttribute('role', 'radiogroup');
  wrap.setAttribute('aria-label', sel.getAttribute('aria-label') || id);
  const addOpt = (opt, parent) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'chip';
    b.textContent = opt.dataset.short || opt.textContent; b.title = opt.textContent;
    b.setAttribute('role', 'radio'); b.dataset.value = opt.value;
    b.onclick = () => { sel.value = opt.value; sel.dispatchEvent(new Event('change')); };
    parent.appendChild(b);
  };
  for (const child of sel.children) {
    if (child.tagName === 'OPTGROUP') {
      const g = document.createElement('div'); g.className = 'chip-group';
      const l = document.createElement('span'); l.className = 'chip-label'; l.textContent = child.label; g.appendChild(l);
      [...child.children].forEach((o) => addOpt(o, g));
      wrap.appendChild(g);
    } else addOpt(child, wrap);
  }
  const sync = () => wrap.querySelectorAll('.chip').forEach((c) => { const on = c.dataset.value === sel.value; c.classList.toggle('on', on); c.setAttribute('aria-checked', on); });
  sel.addEventListener('change', sync); sync();
  sel.classList.add('sr-only'); sel.tabIndex = -1;
  sel.after(wrap);
}
['m-video', 'm-audio', 'p-action', 'i-fmt', 'p-fmt', 'i-fit', 'w-kind'].forEach(chipify);
bindRange('w-op', (v) => v + '%');

// Watermark: show only the rows the chosen kind needs; the logo is decoded once for the whole batch.
function syncWatermarkUI() {
  const k = $('w-kind').value;
  $('w-text-row').hidden = k !== 'text';
  $('w-logo-row').hidden = k !== 'logo';
  $('w-place').hidden = $('w-op-row').hidden = k === 'none';
}
$('w-kind').addEventListener('change', syncWatermarkUI); syncWatermarkUI();
$('w-logo-btn').onclick = () => $('w-logo').click();
$('w-logo').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    if (wmLogo && wmLogo.close) wmLogo.close();
    wmLogo = await decodeImage(f);
    $('w-logo-name').textContent = f.name;
  } catch (err) { wmLogo = null; $('w-logo-name').textContent = 'Could not read that image'; }
  scheduleRefresh();
};

// Trim fields: flag times that can't be read, or an end before the start.
function syncEditUI() {
  const s = settings();
  $('m-start').classList.toggle('bad', Number.isNaN(s.mStart));
  $('m-end').classList.toggle('bad', Number.isNaN(s.mEnd) || (Number.isFinite(s.mEnd) && s.mEnd <= (s.mStart || 0)));
}
['m-start', 'm-end'].forEach((id) => $(id).addEventListener('input', syncEditUI));

// Rename: token buttons insert at the cursor.
for (const [tok, label] of [['{name}', 'original name'], ['{n}', 'number'], ['{date}', 'file date']]) {
  const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.textContent = tok; b.title = 'Insert the ' + label;
  b.onclick = () => {
    const el = $('r-pattern'), a = el.selectionStart ?? el.value.length, z = el.selectionEnd ?? a;
    el.value = el.value.slice(0, a) + tok + el.value.slice(z); el.focus(); el.setSelectionRange(a + tok.length, a + tok.length);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  $('r-tokens').appendChild(b);
}

function syncPdfUI() {
  const a = $('p-action').value;
  $('p-fmt-row').hidden = a !== 'images';
  $('p-dpi-row').hidden = !(a === 'images' || a === 'compress');
  $('p-q-row').hidden = !(a === 'compress' || (a === 'images' && $('p-fmt').value !== 'png'));
  $('p-note').textContent = {
    compress: 'Re-renders every page as an image. Big savings on scanned or image-heavy PDFs, but the text stops being selectable.',
    images: 'Makes one image per page.',
    split: 'Makes one PDF per page, with no quality loss.',
    merge: 'Joins the PDFs in the order they appear in the queue.',
  }[a];
}
$('p-action').addEventListener('change', syncPdfUI); $('p-fmt').addEventListener('change', syncPdfUI); syncPdfUI();

// Image resizer. Pixel and percentage modes remember their own last value.
const IMG_QUICK = {
  long: [800, 1280, 1920, 2560, 3840], width: [640, 1080, 1280, 1920], height: [480, 720, 1080, 1440],
  percent: [25, 50, 75, 150], exact: [[1080, 1080], [1080, 1350], [1920, 1080], [1200, 630]],
};
let lastPx = 1920, lastPct = 50, lastMode = $('i-mode').value;
function syncImageUI() {
  const mode = $('i-mode').value, fit = $('i-fit').value, fmt = $('i-fmt').value, size = $('i-size');
  if ((mode === 'percent') !== (lastMode === 'percent')) {
    if (lastMode === 'percent') { lastPct = +size.value || lastPct; size.value = lastPx; }
    else if (lastMode !== 'none') { lastPx = +size.value || lastPx; size.value = lastPct; }
    else size.value = mode === 'percent' ? lastPct : lastPx;
  }
  lastMode = mode;
  // "Remove metadata" copies each image as it is, so resizing, quality and watermark don't apply.
  const strip = fmt === 'strip';
  $('i-mode').closest('.field').hidden = strip;
  $('more-wm').hidden = strip;
  $('i-size-row').hidden = strip || mode === 'none';
  $('i-size-lbl').textContent = { long: 'Longest side', width: 'Width', height: 'Height', percent: 'Scale', exact: 'Width × height' }[mode] || '';
  $('i-unit').textContent = mode === 'percent' ? '%' : 'px';
  size.max = mode === 'percent' ? 1000 : 20000;
  $('i-h-wrap').hidden = mode !== 'exact';
  $('i-fit-row').hidden = strip || mode !== 'exact';
  $('i-noup-row').hidden = strip || mode === 'none' || mode === 'percent' || (mode === 'exact' && fit !== 'fit');
  $('i-q-row').hidden = strip || fmt === 'png';
  const quick = $('i-quick'); quick.textContent = '';
  for (const q of IMG_QUICK[mode] || []) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'chip';
    b.textContent = Array.isArray(q) ? q[0] + '×' + q[1] : q + (mode === 'percent' ? '%' : '');
    b.onclick = () => { size.value = Array.isArray(q) ? q[0] : q; if (Array.isArray(q)) $('i-h').value = q[1]; };
    quick.appendChild(b);
  }
}
['i-mode', 'i-fit', 'i-fmt'].forEach((id) => $(id).addEventListener('change', syncImageUI)); syncImageUI();

// ---------- what will happen: settings summaries, per-file plans, image preview ----------
const optText = (id) => { const o = $(id).selectedOptions[0]; return o ? (o.dataset.short || o.textContent) : ''; };
function refreshSummaries() {
  const s = settings();
  const q = s.crf <= 21 ? 'High quality' : s.crf <= 28 ? 'Good quality' : 'Small files';
  const audioOnlyPage = SINGLE && SINGLE.sub === 'audio' && !items.some((i) => i.sub === 'video');
  $('sum-media').textContent = s.copy ? 'Container only · ' + s.abr
    : audioOnlyPage ? 'Bitrate ' + s.abr
    : [q, s.res ? 'max ' + s.res + 'p' : 'original size', optText('m-preset'), s.abr].join(' · ');
  const pdfHas = s.pAction === 'compress' || s.pAction === 'images';
  $('more-pdf').hidden = !pdfHas;
  $('sum-pdf').textContent = pdfHas ? s.dpi + ' DPI' + ($('p-q-row').hidden ? '' : ' · ' + Math.round(s.pQ * 100) + '%') : '';
  const iParts = [];
  if (!$('i-q-row').hidden) iParts.push('Quality ' + Math.round(s.iQ * 100) + '%');
  if (!$('i-noup-row').hidden) iParts.push(s.iNoUp ? 'never enlarge' : 'may enlarge');
  $('sum-image').textContent = iParts.join(' · ');
  $('more-image').hidden = !iParts.length;
  $('sum-wm').textContent = s.wKind === 'none' ? 'None'
    : (s.wKind === 'text' ? (s.wText.trim() ? '“' + (s.wText.length > 18 ? s.wText.slice(0, 17) + '…' : s.wText) + '”' : 'type your text')
      : wmLogo ? 'Logo' : 'choose a logo') + ' · ' + optText('w-pos').toLowerCase();
  const t = trimOf(s), e = [];
  if (t) e.push('Cut ' + trimText(t));
  if (s.mRotate) e.push('rotate ' + s.mRotate + '°');
  if (s.mMute) e.push('no sound');
  if (s.mJoin) e.push('join audio');
  $('sum-edit').textContent = e.length ? e.join(' · ') : 'Off';
}
const IMG_LABEL = { 'image/jpeg': 'JPG', 'image/png': 'PNG', 'image/webp': 'WebP' };
function outDims(it, s) {
  if (!it.dims) return null;
  let { dw: w, dh: h } = planResize(it.dims.w, it.dims.h, s);
  if (w * h > MAX_IMAGE_PIXELS) { const k = Math.sqrt(MAX_IMAGE_PIXELS / (w * h)); w = Math.floor(w * k); h = Math.floor(h * k); }
  return { w, h };
}
function planFor(it, s, names) {
  if (it.kind === 'pdf') {
    return { compress: 'smaller PDF', images: s.pFmt.toUpperCase() + ' per page · ' + s.dpi + ' DPI', split: 'one PDF per page', merge: 'merged.pdf' }[s.pAction];
  }
  if (it.kind === 'file') return (names || renameAll(s)).get(it) || '';
  if (it.kind === 'image') {
    if (s.iFmt === 'strip') return ['jpg', 'jpeg', 'jfif', 'png', 'webp'].includes(extOf(it.file.name)) ? 'Same image · metadata removed' : IMG_LABEL[keepFormatType(it.file)] + ' · metadata removed';
    const fmt = s.iFmt === 'keep' ? IMG_LABEL[keepFormatType(it.file)] : s.iFmt === 'pdf-each' ? 'PDF' : s.iFmt === 'pdf-one' ? 'images.pdf' : s.iFmt.toUpperCase();
    const wm = s.wKind !== 'none' ? ' · watermark' : '';
    if (s.iMode === 'none' && it.dims) return fmt + ' · ' + it.dims.w + '×' + it.dims.h + wm;
    const d = outDims(it, s);
    return (d ? fmt + ' · ' + d.w + '×' + d.h : fmt) + wm;
  }
  const t = trimOf(s), cut = t ? ' · cut ' + trimText(t) : '';
  if (it.sub === 'audio') {
    if (s.mJoin && items.filter((i) => i.sub === 'audio').length > 1) return 'joined into one ' + s.mAudio.toUpperCase() + cut;
    return s.mAudio.toUpperCase() + (['wav', 'flac'].includes(s.mAudio) ? '' : ' · ' + s.abr) + cut;
  }
  const v = s.mVideo;
  if (['mp3', 'm4a', 'wav', 'flac'].includes(v)) return v.toUpperCase() + ' · sound only' + cut;
  const extra = cut + (s.mRotate ? ' · rotated ' + s.mRotate + '°' : '') + (s.mMute && v !== 'gif' ? ' · no sound' : '');
  if (v === 'gif') return 'GIF · max ' + (s.res || 480) + 'p' + extra;
  return v.toUpperCase() + (s.copy ? ' · container only' : s.res ? ' · max ' + s.res + 'p' : '') + extra;
}
function refreshPlans() {
  const s = settings(), names = renameAll(s);
  for (const it of items) { const el = it.el && it.el.querySelector('.t-plan'); if (el) el.textContent = planFor(it, s, names) || ''; }
  drawPreview();
}
let refreshQueued = false;
function scheduleRefresh() {
  if (refreshQueued) return; refreshQueued = true;
  // A microtask, not requestAnimationFrame: it batches one burst of events and also runs in background tabs.
  Promise.resolve().then(() => { refreshQueued = false; refreshSummaries(); refreshPlans(); });
}
document.querySelector('.stations').addEventListener('change', scheduleRefresh);
document.querySelector('.stations').addEventListener('input', scheduleRefresh);
document.querySelector('.stations').addEventListener('click', (e) => { if (e.target.closest('.chip')) scheduleRefresh(); });

// Image size and a small thumbnail, read in the background one file at a time.
const THUMB = 320, META_MAX = 400;
let metaBusy = false;
async function loadImageMeta() {
  if (metaBusy) return; metaBusy = true;
  try {
    for (;;) {
      const it = items.filter((i) => i.kind === 'image').slice(0, META_MAX).find((i) => !i.dims && !i.metaFailed);
      if (!it) break;
      try {
        const img = await decodeImage(it.file);
        const w = img.width || img.naturalWidth, h = img.height || img.naturalHeight;
        if (!w || !h) throw new Error('no size');
        const k = Math.min(1, THUMB / Math.max(w, h));
        const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
        const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height);
        if (img.close) img.close();
        const blob = await canvasToBlob(c, 'image/webp', 0.8);
        it.dims = { w, h }; it.thumbCanvas = c;
        if (blob) {
          it.thumb = URL.createObjectURL(blob);
          const slot = it.el && it.el.querySelector('.t-no');
          if (slot && !slot.querySelector('img')) { const im = new Image(); im.src = it.thumb; im.alt = ''; slot.appendChild(im); }
        }
      } catch (e) { it.metaFailed = true; }
      if (it.el) { const el = it.el.querySelector('.t-plan'); if (el) el.textContent = planFor(it, settings()) || ''; }
      if (items.filter((i) => i.dims).length <= 1 || items[pvIndex] === it) drawPreview();
    }
  } finally { metaBusy = false; }
}
function freeThumb(it) { if (it.thumb) URL.revokeObjectURL(it.thumb); it.thumb = null; it.thumbCanvas = null; }

let pvIndex = 0;
function previewItems() { return items.filter((i) => i.kind === 'image' && i.thumbCanvas); }
function drawPreview() {
  const list = previewItems(), fig = $('i-preview');
  fig.hidden = !list.length || $('i-fmt').value === 'strip';
  if (fig.hidden) return;
  pvIndex = Math.min(pvIndex, list.length - 1);
  const it = list[pvIndex], s = settings(), src = it.thumbCanvas;
  const { w, h } = it.dims, sc = src.width / w;
  const p = planResize(w, h, s), out = outDims(it, s);
  const cv = $('pv-canvas'), ctx = cv.getContext('2d'), stageW = 300, stageH = 168;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const crop = s.iMode === 'exact' && s.iFit === 'crop', stretch = s.iMode === 'exact' && s.iFit === 'stretch';
  // Stretch shows the output shape; everything else shows the source, with the crop marked.
  const aspect = stretch ? out.w / out.h : w / h;
  let cw = stageW, ch = cw / aspect; if (ch > stageH) { ch = stageH; cw = ch * aspect; }
  cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr); cv.style.width = Math.round(cw) + 'px'; cv.style.height = Math.round(ch) + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, cw, ch);
  // Watermark sizes scale with the image, so the small preview shows it in proportion.
  if (!crop) drawWatermark(ctx, cw, ch, s);
  if (crop) {
    const k = cw / w, rx = p.sx * k, ry = p.sy * k, rw = p.sw * k, rh = p.sh * k;
    ctx.fillStyle = 'rgba(20,18,15,.62)';
    ctx.beginPath(); ctx.rect(0, 0, cw, ch); ctx.rect(rx, ry, rw, rh); ctx.fill('evenodd');
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]); ctx.strokeRect(rx + .75, ry + .75, rw - 1.5, rh - 1.5); ctx.setLineDash([]);
  }
  const what = crop ? ' · dark edges are cropped' + (s.wKind !== 'none' ? ' (watermark goes on the result)' : '') : stretch ? ' · stretched' : '';
  const name = it.file.name.length > 22 ? it.file.name.slice(0, 20) + '…' : it.file.name;
  $('pv-cap').innerHTML = '';
  $('pv-cap').append(name + ' ', Object.assign(document.createElement('b'), { textContent: w + '×' + h + ' → ' + out.w + '×' + out.h }), what);
  $('pv-cap').title = it.file.name;
  $('pv-pos').textContent = (pvIndex + 1) + '/' + list.length;
  document.querySelector('.pv-nav').hidden = list.length < 2;
}
$('pv-prev').onclick = () => { const n = previewItems().length; pvIndex = (pvIndex - 1 + n) % n; drawPreview(); };
$('pv-next').onclick = () => { pvIndex = (pvIndex + 1) % previewItems().length; drawPreview(); };
scheduleRefresh(); // runs after the landing-page preset below has been applied

// Landing pages (e.g. /pdf-to-png/) preselect their conversion via <body data-preset='{"id":"value"}'>.
(function applyPreset() {
  let preset = {};
  try { preset = JSON.parse(document.body.dataset.preset || '{}'); } catch (e) { return; }
  for (const [id, value] of Object.entries(preset)) {
    const el = $(id); if (!el) continue;
    if (el.tagName === 'DETAILS') { el.open = !!value; continue; }
    if (el.type === 'checkbox') { el.checked = !!value; el.dispatchEvent(new Event('change', { bubbles: true })); }
    else { el.value = String(value); el.dispatchEvent(new Event(el.type === 'range' ? 'input' : 'change')); }
  }
})();
// Landing pages (body has data-focus) become single-purpose: their station only, and the choice the
// page is about (e.g. "MP3") shown as fixed, with a Change link for anyone who wants something else.
function setupSingle() {
  const focus = document.body.dataset.focus;
  if (!focus) return null;
  let preset = {};
  try { preset = JSON.parse(document.body.dataset.preset || '{}'); } catch (e) { /* keep {} */ }
  const single = { focus, sub: focus === 'media' ? ('m-video' in preset ? 'video' : 'audio') : null };
  document.body.classList.add('single');
  if (single.sub === 'audio') document.body.classList.add('single-audio');
  if (single.sub) document.querySelector('#card-media h2').textContent = single.sub === 'audio' ? 'Audio' : 'Video';
  if (single.sub === 'audio') $('edit-t').textContent = 'Trim and join';
  $('stations-label').textContent = 'Settings · apply to every file you add';
  for (const id of ['m-video', 'm-audio', 'p-action', 'p-fmt', 'i-fmt']) {
    // Broad pages ("Video converter") leave the format open; specific ones ("WAV to MP3") fix it.
    if (!(id in preset) || document.body.dataset.lock === 'off') continue;
    const sel = $(id), field = sel.closest('.field');
    const row = document.createElement('div'); row.className = 'lock-row';
    const val = document.createElement('span'); val.className = 'lock-val';
    const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'lock-change'; btn.textContent = 'Change';
    btn.onclick = () => { field.classList.remove('is-locked'); const first = field.querySelector('.chip.on, .chip, select'); if (first) first.focus(); };
    row.append(val, btn);
    const lbl = field.querySelector('.lbl'); lbl.after(row);
    const sync = () => { const o = sel.selectedOptions[0]; val.textContent = o ? o.textContent : ''; };
    sel.addEventListener('change', sync); sync();
    field.classList.add('is-locked');
  }
  return single;
}
const SINGLE = setupSingle();
if (SINGLE && SINGLE.focus === 'file') $('conc').closest('label').hidden = true; // renaming has nothing to run in parallel
updateCounts();

// Turbo uses 4 threads per video; on machines with 8+ cores, two videos at once uses the rest.
$('conc').value = String(CAN_TURBO ? (CORES >= 8 ? 2 : 1) : Math.max(1, Math.min(2, Math.floor(CORES / 2))));
$('engine-mode').textContent = 'MP4, MOV, MKV, WebM and M4A are encoded by your browser’s built-in, often hardware-accelerated encoders. MP3, WAV, FLAC, OGG, Opus and GIF use FFmpeg' + (CAN_TURBO ? ' in turbo mode' : '') + ' (about 31 MB, loaded the first time it’s needed).';
$('engine-mode').classList.add('turbo');

if (!('showDirectoryPicker' in window)) $('pickDir').hidden = true;
$('pickDir').onclick = async () => {
  try {
    dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    $('pickDir').textContent = '→ ' + dirHandle.name;
    $('pickDir').title = 'Results are saved straight into “' + dirHandle.name + '”. Existing files are never overwritten.';
    $('pickDir').classList.add('on');
  } catch (e) { /* cancelled */ }
};

function settings() {
  return {
    mVideo: $('m-video').value, mAudio: $('m-audio').value, res: +$('m-res').value, crf: +$('m-crf').value,
    preset: $('m-preset').value, abr: $('m-abr').value, copy: $('m-copy').checked,
    pAction: $('p-action').value, pFmt: $('p-fmt').value, dpi: +$('p-dpi').value, pQ: +$('p-q').value / 100,
    iFmt: $('i-fmt').value, iMode: $('i-mode').value, iSize: +$('i-size').value, iH: +$('i-h').value,
    iFit: $('i-fit').value, iNoUp: $('i-noup').checked, iQ: +$('i-q').value / 100,
    mStart: parseClock($('m-start').value), mEnd: parseClock($('m-end').value),
    mRotate: +$('m-rotate').value, mMute: $('m-mute').checked, mJoin: $('m-join').checked,
    wKind: $('w-kind').value, wText: $('w-text').value, wPos: $('w-pos').value, wSize: +$('w-size').value, wOp: +$('w-op').value / 100,
    rPattern: $('r-pattern').value, rStart: Math.max(0, Math.floor(+$('r-start').value) || 0), rPad: +$('r-pad').value,
    rFind: $('r-find').value, rRepl: $('r-repl').value, rCase: $('r-case').value, rSpace: $('r-space').value,
    conc: +$('conc').value,
  };
}
// "90", "1:30", "1:02:30.5" -> seconds. Empty -> null. Anything else -> NaN (shown as an error).
function parseClock(v) {
  v = String(v || '').trim().replace(',', '.');
  if (!v) return null;
  if (!/^\d+(\.\d+)?$|^\d+:[0-5]?\d(\.\d+)?$|^\d+:[0-5]?\d:[0-5]?\d(\.\d+)?$/.test(v)) return NaN;
  return v.split(':').reduce((t, x) => t * 60 + parseFloat(x), 0);
}
function fmtClock(t) {
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t - Math.floor(t / 60) * 60;
  const ss = (sec < 10 ? '0' : '') + (Number.isInteger(sec) ? sec : sec.toFixed(1));
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + ss;
}
// The cut to apply, or null. Invalid or backwards times mean "no cut" and are flagged in the form.
function trimOf(s) {
  const a = Number.isFinite(s.mStart) && s.mStart > 0 ? s.mStart : null, b = Number.isFinite(s.mEnd) ? s.mEnd : null;
  if (a === null && b === null) return null;
  if (b !== null && b <= (a || 0)) return null;
  return { start: a, end: b };
}
function trimText(t) { return t ? (t.start ? fmtClock(t.start) : '0:00') + '–' + (t.end !== null ? fmtClock(t.end) : 'end') : ''; }

// ---------- bulk rename ----------
function renamedName(it, s, index, count) {
  const ext = extOf(it.file.name);
  const digits = s.rPad || String(s.rStart + Math.max(0, count - 1)).length;
  const d = new Date(it.file.lastModified || Date.now());
  const date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  let n = (s.rPattern || '{name}')
    .replace(/\{name\}/gi, baseOf(it.file.name))
    .replace(/\{n\}/gi, String(s.rStart + index).padStart(digits, '0'))
    .replace(/\{date\}/gi, date);
  if (s.rFind) n = n.split(s.rFind).join(s.rRepl);
  if (s.rCase === 'lower') n = n.toLowerCase(); else if (s.rCase === 'upper') n = n.toUpperCase();
  if (s.rSpace !== 'keep') n = n.replace(/\s+/g, s.rSpace);
  n = n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^[\s.]+|[\s.]+$/g, '') || 'file';
  const rawExt = it.file.name.slice(it.file.name.length - ext.length); // the extension as written, case kept
  return n + (ext ? '.' + (s.rCase === 'lower' ? ext : s.rCase === 'upper' ? ext.toUpperCase() : rawExt) : '');
}
function renameAll(s) {
  const list = items.filter((i) => i.kind === 'file');
  return new Map(list.map((it, i) => [it, renamedName(it, s, i, list.length)]));
}

// ---------- rendering ----------
const STATUS_TEXT = { queued: 'Waiting', running: 'Working', done: 'Done', error: 'Failed', cancelled: 'Stopped' };
function renderList() {
  const list = $('list');
  list.innerHTML = '';
  $('queue').classList.toggle('empty', !items.length);
  items.forEach((it, idx) => {
    const row = document.createElement('li'); row.className = 'ticket'; row.dataset.kind = it.sub;
    row.innerHTML = '<span class="t-no"></span>' +
      '<div class="t-main"><div class="t-name"></div><div class="t-meta"><span class="t-kind"></span><span class="t-size"></span><span class="t-plan"></span></div></div>' +
      '<div class="t-state"><span class="t-status"></span><div class="t-bar"><i></i></div></div>' +
      '<button class="t-rm" type="button" aria-label="Remove">✕</button><div class="t-outs"></div>';
    row.querySelector('.t-no').textContent = String(idx + 1).padStart(2, '0');
    if (it.thumb) { const im = new Image(); im.src = it.thumb; im.alt = ''; row.querySelector('.t-no').appendChild(im); }
    const nm = row.querySelector('.t-name');
    nm.textContent = it.file.webkitRelativePath || it.file.name; nm.title = it.file.name;
    row.querySelector('.t-kind').textContent = it.sub;
    row.querySelector('.t-size').textContent = fmtSize(it.file.size);
    row.querySelector('.t-rm').onclick = () => { if (it.status === 'running') return; freeThumb(it); items = items.filter((x) => x !== it); renderList(); };
    it.el = row;
    list.appendChild(row);
    updateRow(it);
  });
  updateCounts();
  refreshSummaries();
  refreshPlans();
  loadImageMeta();
}
function linkFor(out) {
  if (out.saved) { const s = document.createElement('span'); s.className = 'out saved'; s.textContent = '✓ ' + out.name + ' · ' + fmtSize(out.size); s.title = 'Saved to your folder'; return s; }
  const a = document.createElement('a'); a.className = 'out';
  if (!out.url) out.url = URL.createObjectURL(out.blob);
  a.href = out.url; a.download = out.name; a.textContent = '↓ ' + out.name + ' · ' + fmtSize(out.size);
  return a;
}
function updateRow(it) {
  const row = it.el; if (!row) return;
  row.dataset.status = it.status;
  const st = row.querySelector('.t-status');
  let txt = STATUS_TEXT[it.status];
  if (it.status === 'running' && it.progress > 0) txt = Math.round(it.progress * 100) + '%';
  if (it.status === 'done' && it.note) txt = it.note;
  st.textContent = txt; st.title = txt;
  row.querySelector('.t-bar > i').style.width = (it.status === 'done' ? 100 : Math.round(it.progress * 100)) + '%';
  row.querySelector('.t-rm').disabled = it.status === 'running';
  const outs = row.querySelector('.t-outs');
  if (outs.childElementCount !== Math.min(it.outputs.length, 41)) {
    outs.innerHTML = '';
    it.outputs.slice(0, 40).forEach((o) => outs.appendChild(linkFor(o)));
    if (it.outputs.length > 40) { const s = document.createElement('span'); s.className = 'out more'; s.textContent = '+ ' + (it.outputs.length - 40) + ' more in the ZIP'; outs.appendChild(s); }
  }
  let ed = row.querySelector('.t-err');
  if (it.status === 'error' && it.error) {
    if (!ed) { ed = document.createElement('pre'); ed.className = 't-err'; row.appendChild(ed); }
    ed.textContent = it.error;
  } else if (ed) ed.remove();
}
function renderBatch() {
  const box = $('batchOuts'); box.innerHTML = '';
  box.hidden = !batchOutputs.length;
  if (!batchOutputs.length) return;
  const label = document.createElement('span'); label.className = 'batch-label'; label.textContent = 'Combined'; box.appendChild(label);
  batchOutputs.forEach((o) => box.appendChild(linkFor(o)));
}
function allOutputs() { return batchOutputs.concat(...items.map((i) => i.outputs)); }
function updateCounts() {
  const c = { media: 0, pdf: 0, image: 0, file: 0 };
  items.forEach((i) => c[i.kind]++);
  for (const k in c) {
    $('cnt-' + k).textContent = c[k];
    $('card-' + k).classList.toggle('idle', items.length > 0 && !c[k]);
    // Landing pages show only their own station, plus any other station a dropped file needs.
    if (SINGLE) $('card-' + k).hidden = k !== SINGLE.focus && !c[k];
    else if (k === 'file') $('card-file').hidden = true; // rename has its own page
  }
  if (SINGLE && SINGLE.focus === 'media') {
    const hasVideo = items.some((i) => i.sub === 'video'), hasAudio = items.some((i) => i.sub === 'audio');
    $('m-video').closest('.field').hidden = SINGLE.sub === 'audio' && !hasVideo;
    $('m-audio').closest('.field').hidden = SINGLE.sub === 'video' && !hasAudio;
    document.querySelectorAll('#card-media .v-only').forEach((f) => f.classList.toggle('has-video', hasVideo));
    document.querySelectorAll('#card-media .a-only').forEach((f) => f.classList.toggle('has-audio', hasAudio));
  }
  const done = items.filter((i) => i.status === 'done').length;
  const failed = items.filter((i) => i.status === 'error').length;
  const total = items.reduce((s, i) => s + i.file.size, 0);
  const outTotal = allOutputs().reduce((s, o) => s + o.size, 0);
  $('stat-files').textContent = items.length;
  $('stat-size').textContent = items.length ? fmtSize(total) : '—';
  $('stat-done').textContent = done + (failed ? ' · ' + failed + ' failed' : '');
  $('stat-out').textContent = outTotal ? fmtSize(outTotal) : '—';
  const pending = items.filter((i) => i.status !== 'done').length;
  $('startBtn').disabled = running || !pending;
  const verb = SINGLE && SINGLE.focus === 'file' ? ['Rename', 'Renaming…'] : ['Convert', 'Converting…'];
  $('startLabel').textContent = running ? verb[1] : pending ? verb[0] + ' ' + pending + ' file' + (pending > 1 ? 's' : '') : verb[0];
  $('stopBtn').hidden = !running;
  $('resetBtn').disabled = running || !items.length;
  $('clearBtn').disabled = running || !items.length;
  $('zipBtn').disabled = running || !allOutputs().some((o) => o.blob);
  document.body.classList.toggle('running', running);
}

// ---------- output ----------
// Find a name that doesn't already exist in the chosen folder, so nothing is ever overwritten.
async function freeNameInDir(name) {
  for (let k = 1; ; k++) {
    const n = k === 1 ? name : withSuffix(name, k);
    try { await dirHandle.getFileHandle(n); }
    catch (e) {
      if (e.name === 'NotFoundError') return n;
      if (e.name !== 'TypeMismatchError') throw e; // a folder has this name: try the next one
    }
  }
}
async function emit(item, name, blob) {
  name = uniqueName(name);
  const out = { name, size: blob.size, blob };
  if (dirHandle) {
    out.name = await freeNameInDir(name);
    const fh = await dirHandle.getFileHandle(out.name, { create: true });
    const w = await fh.createWritable(); await w.write(blob); await w.close();
    out.saved = true; out.blob = null;
  }
  if (item) { item.outputs.push(out); updateRow(item); } else { batchOutputs.push(out); renderBatch(); }
  updateCounts();
}

// ---------- media engine (ffmpeg.wasm) ----------
const engineURLs = {}, enginePromises = {};
const ENGINE_NAME = { mt: 'turbo engine', st: 'media engine' };
function loadMediaEngine(mode) {
  if (!enginePromises[mode]) enginePromises[mode] = (async () => {
    const label = 'Loading the ' + ENGINE_NAME[mode] + '…';
    setEngine(label);
    await loadScript(LIB.ffmpeg);
    const wasmURL = await fetchBlobURL(mode === 'mt' ? LIB.coreMtWasm : LIB.coreWasm, 'application/wasm',
      (g, t) => setEngine(label + ' ' + (t ? Math.round(Math.min(1, g / t) * 100) + '%' : fmtSize(g))));
    engineURLs[mode] = mode === 'mt'
      ? { classWorkerURL: LIB.ffWorker, coreURL: LIB.coreMtJs, wasmURL, workerURL: LIB.coreMtWorker }
      : { classWorkerURL: LIB.ffWorker, coreURL: LIB.coreJs, wasmURL };
  })().catch((e) => { delete enginePromises[mode]; throw e; });
  return enginePromises[mode];
}
class Slot {
  constructor() { this.ff = null; this.mode = null; this.onLog = null; }
  async ensure(mode) {
    if (this.ff && this.mode !== mode) this.kill();
    if (!this.ff) {
      await loadMediaEngine(mode);
      const ff = new FFmpegWASM.FFmpeg();
      ff.on('log', ({ message }) => this.onLog && this.onLog(message));
      await ff.load(engineURLs[mode]);
      this.ff = ff; this.mode = mode;
    }
    return this.ff;
  }
  kill() { try { this.ff && this.ff.terminate(); } catch (e) {} this.ff = null; this.mode = null; }
}
function engineFor(it, s) {
  if (forceEngine) return forceEngine;
  return CAN_TURBO && it.file.size < TURBO_MAX_INPUT ? 'mt' : 'st';
}
const slots = [];
const parseTime = (s) => { const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0; };

// ---------- which encoder handles which format ----------
// H.264, AAC and VP9 output is produced by the browser's own encoders (WebCodecs, driven by
// Mediabunny). The browser vendor licenses those codecs, so BatchConv never runs x264 or
// FFmpeg's AAC encoder. FFmpeg only produces royalty-free formats (MP3, WAV, FLAC, OGG, GIF)
// and decodes old formats the browser can't read (AVI, WMV, FLV, …).
// Opus also goes to the browser: the FFmpeg build's libopus crashes on stereo input.
const BROWSER_TARGETS = new Set(['mp4', 'mov', 'mkv', 'webm', 'm4a', 'opus']);
class UnreadableInput extends Error {}
let MB = null;
async function loadMediabunny() { if (!MB) MB = await import(LIB.mediabunny); return MB; }
const activeConversions = new Set();
const bitsPerSecond = (abr) => parseInt(abr, 10) * 1000;
function qualityFor(crf) {
  const M = MB;
  return crf <= 21 ? M.QUALITY_VERY_HIGH : crf <= 26 ? M.QUALITY_HIGH : crf <= 30 ? M.QUALITY_MEDIUM : crf <= 34 ? M.QUALITY_LOW : M.QUALITY_VERY_LOW;
}

// Convert with the browser's built-in codecs. Throws UnreadableInput when the browser can't read
// or decode the file, so the caller can let FFmpeg decode it first.
async function browserConvert(it, file, target, s, progressFrom = 0) {
  const M = await loadMediabunny();
  const audioOnly = target === 'm4a' || target === 'opus';
  const vcodec = target === 'webm' ? 'vp9' : 'avc';
  const acodec = target === 'webm' || target === 'opus' ? 'opus' : 'aac';
  if (!audioOnly && !(await M.canEncodeVideo(vcodec))) {
    throw new Error('This browser has no built-in ' + (vcodec === 'avc' ? 'H.264' : 'VP9') + ' encoder. Use Chrome, Edge or Safari, or pick another output format.');
  }
  if (!(await M.canEncodeAudio(acodec))) {
    throw new Error('This browser has no built-in ' + (acodec === 'aac' ? 'AAC' : 'Opus') + ' audio encoder. Use Chrome, Edge or Safari, or pick another output format.');
  }
  const input = new M.Input({ source: new M.BlobSource(file), formats: M.ALL_FORMATS });
  try {
    let conv;
    try {
      const format = {
        mp4: () => new M.Mp4OutputFormat({ fastStart: 'in-memory' }),
        m4a: () => new M.Mp4OutputFormat({ fastStart: 'in-memory' }),
        mov: () => new M.MovOutputFormat({ fastStart: 'in-memory' }),
        mkv: () => new M.MkvOutputFormat(),
        webm: () => new M.WebMOutputFormat(),
        opus: () => new M.OggOutputFormat(),
      }[target]();
      const output = new M.Output({ format, target: new M.BufferTarget() });
      const t = trimOf(s);
      conv = await M.Conversion.init({
        input, output, showWarnings: false, tracks: 'primary',
        ...(t ? { trim: { ...(t.start ? { start: t.start } : {}), ...(t.end !== null ? { end: t.end } : {}) } } : {}),
        // "Container only": copy streams when they fit, transcode only what doesn't. Otherwise always re-encode.
        copy: s.copy ? { mode: 'preferred' } : false,
        // In container-only mode pass just the codec: any quality/size setting would force a re-encode.
        video: audioOnly ? { discard: true } : s.copy ? { codec: vcodec, ...(s.mRotate ? { rotate: s.mRotate } : {}) } : (track) => {
          const o = { codec: vcodec, quality: qualityFor(s.crf), ...(s.mRotate ? { rotate: s.mRotate, allowRotationMetadata: false } : {}),
            hardwareAcceleration: s.preset === 'ultrafast' ? 'prefer-hardware' : s.preset === 'medium' ? 'prefer-software' : 'no-preference' };
          if (s.res && track.displayHeight > s.res) o.height = s.res; // never upscale
          return o;
        },
        audio: s.mMute && !audioOnly ? { discard: true } : s.copy ? { codec: acodec }
          : { codec: acodec, bitrate: bitsPerSecond(s.abr), ...(acodec === 'opus' ? { sampleRate: 48000 } : {}) },
      });
    } catch (e) {
      throw new UnreadableInput(e.message || String(e)); // container the browser can't parse
    }
    const undecodable = conv.discardedTracks.filter((d) => d.reason === 'undecodable_source_codec' || d.reason === 'unknown_source_codec');
    const lostVideo = !audioOnly && undecodable.some((d) => d.track.type === 'video');
    const lostAudio = !(s.mMute && !audioOnly) && undecodable.some((d) => d.track.type === 'audio');
    if (lostVideo || lostAudio) throw new UnreadableInput('codec not supported by this browser');
    if (!conv.isValid) {
      throw new Error(audioOnly ? 'This file has no audio track.' : 'This file has no video or audio track the browser can use.');
    }
    conv.onProgress = (p) => { it.progress = Math.min(0.99, progressFrom + p * (1 - progressFrom)); updateRow(it); };
    activeConversions.add(conv);
    try { await conv.execute(); } finally { activeConversions.delete(conv); }
    return new Blob([conv.output.target.buffer], { type: mimeFor(target) });
  } finally {
    input.dispose();
  }
}

// ---------- FFmpeg ----------
function mediaArgs(target, s, isVideo) {
  const a = [];
  const th = String(s.threads || 1);
  if (target === 'intermediate-video') {
    // Near-lossless royalty-free intermediate for old formats: FFmpeg decodes, the browser encodes.
    return { ext: 'mkv', args: ['-map', '0:v:0', '-map', '0:a:0?', '-fps_mode', 'vfr',
      '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '40M', '-crf', '4', '-qmin', '0', '-qmax', '16', '-threads', th,
      '-c:a', 'pcm_s16le'] };
  }
  if (target === 'intermediate-audio') return { ext: 'wav', args: ['-vn', '-c:a', 'pcm_s16le'] };
  const audioOnly = ['mp3', 'wav', 'flac', 'ogg'].includes(target);
  if (s.copy && ['mp3', 'ogg'].includes(target)) {
    return { args: ['-vn', '-map', '0:a:0', '-c', 'copy'], ext: target };
  }
  if (audioOnly) {
    a.push('-vn', '-map_metadata', '0');
    switch (target) {
      case 'mp3': a.push('-c:a', 'libmp3lame', '-b:a', s.abr); break;
      case 'wav': a.push('-c:a', 'pcm_s16le'); break;
      case 'flac': a.push('-c:a', 'flac'); break;
      // Vorbis quality scale instead of a fixed bitrate: a fixed 128k+ fails on low-rate mono input.
      case 'ogg': a.push('-c:a', 'libvorbis', '-q:a', String({ 96: 3, 128: 4, 192: 6, 256: 7, 320: 8 }[parseInt(s.abr, 10)] || 4)); break;
    }
    return { args: a, ext: target };
  }
  if (target === 'gif') {
    const h = s.res || 480;
    const rot = { 90: 'transpose=1,', 180: 'hflip,vflip,', 270: 'transpose=2,' }[s.mRotate] || '';
    a.push('-vf', rot + "fps=12,scale=-2:'min(ih," + h + ")':flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer", '-an', '-loop', '0');
    return { args: a, ext: 'gif' };
  }
  throw new Error('No FFmpeg recipe for ' + target);
}
function friendlyError(log) {
  if (/does not contain any stream|matches no streams/.test(log)) return 'This file has no stream of the kind needed (for example, a video with no audio track).';
  if (/Invalid data found when processing input/.test(log)) return 'The file is damaged or not a media format FFmpeg can read.';
  if (/memory access out of bounds|Cannot enlarge memory|out of memory/i.test(log)) return 'Ran out of memory. Try 1 parallel job, or close other tabs.';
  return null;
}
// Runs one FFmpeg job and returns the output as a Blob.
async function runFFmpeg(slot, it, s, target, progressTo = 1) {
  const ff = await slot.ensure(s.engine);
  const { args, ext } = mediaArgs(target, s, it.sub === 'video');
  const dir = '/in' + it.id;
  const outPath = '/out' + it.id + '.' + ext;
  let duration = 0; const tail = [];
  let lastLog = Date.now(), stalled = false, watchdog = null;
  const cut = trimOf(s), seek = cut && cut.start ? ['-ss', String(cut.start)] : [];
  const len = cut && cut.end !== null ? ['-t', String(cut.end - (cut.start || 0))] : [];
  if (s.engine === 'mt') {
    // Safety net: if turbo goes silent for 20 s, assume a thread deadlock and abort.
    // The caller then retries the file on the standard engine.
    watchdog = setInterval(() => {
      if (Date.now() - lastLog > 20000) { stalled = true; clearInterval(watchdog); slot.kill(); }
    }, 2000);
  }
  slot.onLog = (m) => {
    lastLog = Date.now();
    tail.push(m); if (tail.length > 30) tail.shift();
    if (!duration) {
      const d = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(m);
      if (d) { duration = parseTime(d[1]); if (cut) duration = Math.max(0.1, Math.min(duration, cut.end ?? Infinity) - (cut.start || 0)); }
    }
    const t = /time=\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(m);
    if (t && duration) { it.progress = Math.min(0.99, progressTo * parseTime(t[1]) / duration); updateRow(it); }
  };
  await ff.createDir(dir);
  let inPath, mounted = false;
  // WORKERFS reads the file straight from disk instead of copying it into memory.
  try { mounted = await ff.mount('WORKERFS', { files: [it.file] }, dir); } catch (e) { mounted = false; }
  if (mounted) inPath = dir + '/' + it.file.name;
  else { inPath = dir + '/input.' + (extOf(it.file.name) || 'bin'); await ff.writeFile(inPath, new Uint8Array(await it.file.arrayBuffer())); }
  const pre = s.engine === 'mt' ? ['-threads', '1', '-filter_threads', '1'] : [];
  try {
    let ret;
    try { ret = await ff.exec(['-hide_banner', '-nostdin', '-y', ...pre, ...seek, '-i', inPath, ...len, ...args, outPath]); }
    catch (e) { if (stalled) throw new Error('Turbo engine stalled'); throw e; }
    if (ret !== 0) {
      const log = tail.filter((l) => !/^\s*(frame=|size=)/.test(l) && !/^Aborted/.test(l)).slice(-8).join('\n');
      const nice = friendlyError(log);
      throw new Error(nice ? nice + '\n\n' + log : (log || 'Conversion failed'));
    }
    const data = await ff.readFile(outPath);
    try { await ff.deleteFile(outPath); } catch (e) {}
    return new Blob([data], { type: mimeFor(ext) });
  } finally {
    clearInterval(watchdog);
    slot.onLog = null;
    if (slot.ff === ff) { // skip if the engine was killed (stop or stall): nothing left to clean up
      try { if (mounted) await ff.unmount(dir); else await ff.deleteFile(inPath); } catch (e) {}
      try { await ff.deleteDir(dir); } catch (e) {}
    }
  }
}
// FFmpeg with the two automatic retries: container-copy that doesn't fit -> re-encode,
// and turbo failure -> standard engine.
async function ffmpegJob(slot, it, s, target, threads, progressTo = 1) {
  const mode = engineFor(it, s);
  const attempt = async (engine) => {
    const opts = { ...s, engine, threads: engine === 'mt' ? threads : 1 };
    try { return await runFFmpeg(slot, it, opts, target, progressTo); }
    catch (e) {
      if (!opts.copy || stopRequested || target.startsWith('intermediate')) throw e;
      slot.kill(); it.progress = 0; updateRow(it);
      const blob = await runFFmpeg(slot, it, { ...opts, copy: false }, target, progressTo);
      it.note = 'Done · re-encoded (codec didn’t fit the new container)';
      return blob;
    }
  };
  try { return await attempt(mode); }
  catch (e) {
    // Turbo has a fixed 1 GB of memory and a few known crashes. Retry once on the standard engine.
    if (mode !== 'mt' || stopRequested) throw e;
    slot.kill(); it.progress = 0; updateRow(it);
    setEngine('Retrying ' + it.file.name + ' on the standard engine…');
    const blob = await attempt('st');
    it.note = it.note || 'Done · used the standard engine';
    return blob;
  }
}
async function convertMediaItem(slot, it, s, threads) {
  const target = it.sub === 'video' ? s.mVideo : s.mAudio;
  const name = baseOf(it.file.name) + '.' + target;
  if (!BROWSER_TARGETS.has(target)) {
    await emit(it, name, await ffmpegJob(slot, it, s, target, threads));
    return;
  }
  try {
    await emit(it, name, await browserConvert(it, it.file, target, s));
  } catch (e) {
    if (!(e instanceof UnreadableInput) || stopRequested) throw e;
    // The browser can't read this file (AVI, WMV, FLV, old codecs…). FFmpeg decodes it into a
    // near-lossless royalty-free intermediate, then the browser encodes the final file.
    setEngine('Old format: FFmpeg decodes ' + it.file.name + ', your browser encodes it…');
    const kind = target === 'm4a' || target === 'opus' || it.sub === 'audio' ? 'intermediate-audio' : 'intermediate-video';
    const mid = await ffmpegJob(slot, it, { ...s, copy: false }, kind, threads, 0.5);
    if (stopRequested) return;
    const midFile = new File([mid], 'intermediate.' + (kind === 'intermediate-video' ? 'mkv' : 'wav'), { type: mid.type });
    try {
      await emit(it, name, await browserConvert(it, midFile, target, { ...s, copy: false, mStart: null, mEnd: null }, 0.5));
    } catch (e2) {
      if (e2 instanceof UnreadableInput) throw new Error('This file couldn’t be decoded (' + e.message + ').');
      throw e2;
    }
    it.note = 'Done · decoded by FFmpeg, encoded by your browser';
  }
}
function mimeFor(ext) {
  return ({ mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', gif: 'image/gif', mp3: 'audio/mpeg',
    m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', pdf: 'application/pdf',
    jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' })[ext] || 'application/octet-stream';
}
// Joins audio files into one, in queue order. FFmpeg decodes every file, evens out sample rate and
// channels, and concatenates; MP3/WAV/FLAC/OGG are written by FFmpeg, M4A/Opus by the browser.
const extraSlots = new Set();
async function joinAudio(list, s) {
  const slot = new Slot(); extraSlots.add(slot);
  const target = s.mAudio, viaBrowser = BROWSER_TARGETS.has(target);
  const job = { id: 'join', progress: 0, el: null };
  const show = (p) => list.forEach((it) => { it.progress = p; updateRow(it); });
  list.forEach((it) => { it.status = 'running'; it.progress = 0; it.error = null; it.note = null; updateRow(it); });
  updateCounts();
  const dirs = [];
  try {
    setEngine('Joining ' + list.length + ' audio files…');
    const ff = await slot.ensure(forceEngine || 'st');
    const cut = trimOf(s), inputs = [];
    for (const it of list) {
      const dir = '/j' + it.id; await ff.createDir(dir); dirs.push(dir);
      let path;
      try { await ff.mount('WORKERFS', { files: [it.file] }, dir); path = dir + '/' + it.file.name; }
      catch (e) { path = dir + '/input.' + (extOf(it.file.name) || 'bin'); await ff.writeFile(path, new Uint8Array(await it.file.arrayBuffer())); }
      // The cut applies to each piece before joining.
      if (cut && cut.start) inputs.push('-ss', String(cut.start));
      if (cut && cut.end !== null) inputs.push('-t', String(cut.end - (cut.start || 0)));
      inputs.push('-i', path);
    }
    const n = list.length;
    const filter = list.map((_, i) => '[' + i + ':a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a' + i + ']').join(';') +
      ';' + list.map((_, i) => '[a' + i + ']').join('') + 'concat=n=' + n + ':v=0:a=1[out]';
    const enc = viaBrowser ? { args: ['-c:a', 'pcm_s16le'], ext: 'wav' } : mediaArgs(target, { ...s, copy: false }, false);
    const out = '/joined.' + enc.ext;
    let total = 0, count = 0; const tail = [];
    slot.onLog = (m) => {
      tail.push(m); if (tail.length > 30) tail.shift();
      const d = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(m);
      if (d && count < n) { let x = parseTime(d[1]); if (cut) x = Math.max(0, Math.min(x, cut.end ?? Infinity) - (cut.start || 0)); total += x; count++; }
      const t = /time=\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(m);
      if (t && total) show(Math.min(0.99, (viaBrowser ? 0.5 : 1) * parseTime(t[1]) / total));
    };
    const ret = await ff.exec(['-hide_banner', '-nostdin', '-y', ...inputs, '-filter_complex', filter, '-map', '[out]', ...enc.args.filter((a, i, arr) => a !== '-vn' && !(a === '-map_metadata' || arr[i - 1] === '-map_metadata')), out]);
    if (ret !== 0) {
      const log = tail.filter((l) => !/^\s*(size=)/.test(l)).slice(-8).join('\n');
      throw new Error((friendlyError(log) || 'Joining failed') + '\n\n' + log);
    }
    let blob = new Blob([await ff.readFile(out)], { type: mimeFor(enc.ext) });
    try { await ff.deleteFile(out); } catch (e) {}
    if (viaBrowser) {
      if (stopRequested) return;
      blob = await browserConvert(job, new File([blob], 'joined.wav', { type: 'audio/wav' }), target, { ...s, copy: false, mStart: null, mEnd: null }, 0.5);
    }
    if (stopRequested) return;
    await emit(null, 'joined.' + target, blob);
    list.forEach((it, i) => { it.status = 'done'; it.note = 'Part ' + (i + 1) + ' of joined.' + target; updateRow(it); });
  } catch (e) {
    list.forEach((it) => { it.status = stopRequested ? 'cancelled' : 'error'; it.error = stopRequested ? null : String(e.message || e); updateRow(it); });
    if (!stopRequested) console.error(e);
  } finally {
    slot.kill(); extraSlots.delete(slot); slot.onLog = null;
    updateCounts();
  }
}
async function runMediaPool(list, s) {
  // Browser encoders are hardware-accelerated and FFmpeg turbo jobs reserve 1 GB each, so cap at 2 (turbo) or the setting.
  const n = Math.min(CAN_TURBO ? Math.min(2, s.conc) : s.conc, list.length);
  while (slots.length < n) slots.push(new Slot());
  let idx = 0;
  // Measured: the turbo build (core-mt 0.12.10) crashes with "function signature mismatch" when
  // an encoder uses more than 4 threads. Decoding and filtering stay single-threaded (see runFFmpeg).
  const threads = Math.max(1, Math.min(TURBO_THREADS, Math.floor(CORES / n)));
  setEngine('Converting media · ' + n + ' job' + (n > 1 ? 's' : '') + ' at a time');
  await Promise.all(slots.slice(0, n).map(async (slot) => {
    while (!stopRequested && idx < list.length) {
      const it = list[idx++];
      const ok = await guard(it, () => convertMediaItem(slot, it, s, threads));
      // Recreate the engine after a failure or a very large file so its memory is released.
      if (!ok || it.file.size > 500 * 1024 * 1024) slot.kill();
    }
  }));
}

// ---------- PDF ----------
let pdfjsLib = null;
async function loadPdfLibs(needRender) {
  await loadScript(LIB.pdflib);
  if (needRender && !pdfjsLib) {
    pdfjsLib = await import(LIB.pdfjs);
    pdfjsLib.GlobalWorkerOptions.workerSrc = LIB.pdfjsWorker;
  }
}
// isEvalSupported:false closes off the code-execution path behind CVE-2024-4367 even if a
// future pdf.js regresses; the vendored 4.10.38 is already patched.
const openPdf = (bytes) => pdfjsLib.getDocument({ data: bytes, isEvalSupported: false, enableXfa: false }).promise;
function canvasToBlob(c, type, q) { return new Promise((r) => c.toBlob(r, type, q)); }
async function renderPage(page, dpi, type, q) {
  let scale = dpi / 72;
  const base = page.getViewport({ scale: 1 });
  if (base.width * base.height * scale * scale > MAX_PAGE_PIXELS) scale = Math.sqrt(MAX_PAGE_PIXELS / (base.width * base.height));
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const blob = await canvasToBlob(c, type, q);
  c.width = c.height = 0;
  return { blob, w: base.width, h: base.height };
}
const pad = (n, w) => String(n).padStart(w, '0');
async function processPdf(it, s) {
  const bytes = new Uint8Array(await it.file.arrayBuffer());
  const name = baseOf(it.file.name);
  if (s.pAction === 'split') {
    const src = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    const n = src.getPageCount(), w = String(n).length;
    for (let i = 0; i < n && !stopRequested; i++) {
      const d = await PDFLib.PDFDocument.create();
      const [p] = await d.copyPages(src, [i]); d.addPage(p);
      await emit(it, name + '-p' + pad(i + 1, w) + '.pdf', new Blob([await d.save()], { type: 'application/pdf' }));
      it.progress = (i + 1) / n; updateRow(it);
    }
    return;
  }
  const doc = await openPdf(bytes);
  const n = doc.numPages, w = String(n).length;
  try {
    if (s.pAction === 'images') {
      const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[s.pFmt];
      for (let i = 1; i <= n && !stopRequested; i++) {
        const page = await doc.getPage(i);
        const { blob } = await renderPage(page, s.dpi, type, s.pQ);
        page.cleanup();
        const ext = blob.type === 'image/webp' ? 'webp' : blob.type === 'image/png' ? 'png' : 'jpg';
        await emit(it, name + '-p' + pad(i, w) + '.' + ext, blob);
        it.progress = i / n; updateRow(it);
      }
    } else {
      const out = await PDFLib.PDFDocument.create();
      for (let i = 1; i <= n && !stopRequested; i++) {
        const page = await doc.getPage(i);
        const { blob, w: pw, h: ph } = await renderPage(page, s.dpi, 'image/jpeg', s.pQ);
        page.cleanup();
        const img = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
        out.addPage([pw, ph]).drawImage(img, { x: 0, y: 0, width: pw, height: ph });
        it.progress = i / n; updateRow(it);
      }
      if (stopRequested) return;
      const blob = new Blob([await out.save({ useObjectStreams: true })], { type: 'application/pdf' });
      if (blob.size >= it.file.size) {
        it.note = 'Already small · original kept';
        await emit(it, name + '-compressed.pdf', it.file);
      } else {
        it.note = fmtSize(it.file.size) + ' → ' + fmtSize(blob.size) + ' (−' + Math.round((1 - blob.size / it.file.size) * 100) + '%)';
        await emit(it, name + '-compressed.pdf', blob);
      }
    }
  } finally { doc.destroy(); }
}
async function mergePdfs(list) {
  const out = await PDFLib.PDFDocument.create();
  for (const it of list) {
    if (stopRequested) { it.status = 'cancelled'; updateRow(it); continue; }
    it.status = 'running'; it.progress = 0; updateRow(it);
    try {
      const src = await PDFLib.PDFDocument.load(new Uint8Array(await it.file.arrayBuffer()), { ignoreEncryption: true });
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((p) => out.addPage(p));
      it.status = 'done'; it.note = 'Merged · ' + pages.length + ' page' + (pages.length > 1 ? 's' : '');
    } catch (e) { it.status = 'error'; it.error = String(e.message || e); }
    updateRow(it); updateCounts();
  }
  if (stopRequested || !out.getPageCount()) return;
  await emit(null, 'merged.pdf', new Blob([await out.save({ useObjectStreams: true })], { type: 'application/pdf' }));
}

// ---------- images ----------
const isHeicName = (file) => ['heic', 'heif', 'hif'].includes(extOf(file.name)) || /image\/hei[cf]/.test(file.type || '');
let heicLib = null;
async function decodeHeic(file) {
  if (!heicLib) heicLib = import(LIB.heic).catch((e) => { heicLib = null; throw e; });
  const lib = await heicLib;
  if (!(await lib.isHeic(file)) && !isHeicName(file)) throw new Error('not HEIC');
  return lib.heicTo({ blob: file, type: 'bitmap' });
}
async function decodeImage(file) {
  try { return await createImageBitmap(file); }
  catch (e) {
    // Safari reads HEIC itself; other browsers get libheif, which runs in a worker.
    if (isHeicName(file)) {
      try { return await decodeHeic(file); }
      catch (e3) { throw new Error('This HEIC file could not be read (' + (e3.message || e3) + ').'); }
    }
    const url = URL.createObjectURL(file);
    try { const img = new Image(); img.src = url; await img.decode(); return img; }
    catch (e2) { throw new Error('This browser cannot read this image format.'); }
    finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }
}
// Works out which part of the source to draw (sx, sy, sw, sh) and the output size (dw, dh).
function planResize(w, h, s) {
  const clamp = (v, max) => Math.min(max, Math.max(1, Math.round(v) || 1));
  const S = clamp(s.iSize, s.iMode === 'percent' ? 1000 : 20000), H = clamp(s.iH, 20000);
  const p = { sx: 0, sy: 0, sw: w, sh: h };
  let k = 1;
  switch (s.iMode) {
    case 'long': k = S / Math.max(w, h); break;
    case 'width': k = S / w; break;
    case 'height': k = S / h; break;
    case 'percent': return { ...p, dw: clamp(w * S / 100, 1e6), dh: clamp(h * S / 100, 1e6) };
    case 'exact':
      if (s.iFit === 'stretch') return { ...p, dw: S, dh: H };
      if (s.iFit === 'crop') { // cut the centre to the box's shape, then scale to the box
        const r = S / H;
        if (w / h > r) { p.sw = h * r; p.sx = (w - p.sw) / 2; } else { p.sh = w / r; p.sy = (h - p.sh) / 2; }
        return { ...p, dw: S, dh: H };
      }
      k = Math.min(S / w, H / h); break;
    default: return { ...p, dw: w, dh: h };
  }
  if (s.iNoUp && k > 1) k = 1;
  return { ...p, dw: clamp(w * k, 1e6), dh: clamp(h * k, 1e6) };
}
async function imageToCanvasBlob(file, s, type, it) {
  const img = await decodeImage(file);
  let w0 = img.width || img.naturalWidth, h0 = img.height || img.naturalHeight;
  if (!w0 || !h0) { w0 = 1024; h0 = 1024; }
  let { sx, sy, sw, sh, dw: w, dh: h } = planResize(w0, h0, s);
  if (w * h > MAX_IMAGE_PIXELS) {
    const k = Math.sqrt(MAX_IMAGE_PIXELS / (w * h)); w = Math.max(1, Math.floor(w * k)); h = Math.max(1, Math.floor(h * k));
    if (it) it.note = 'Done · scaled to ' + w + '×' + h + ' (50 MP limit)';
  }
  // Big reductions are done in halving steps, which keeps fine detail sharper than one jump.
  let src = img, step = null;
  while (sw / 2 >= w && sh / 2 >= h) {
    const c = document.createElement('canvas'); c.width = Math.round(sw / 2); c.height = Math.round(sh / 2);
    const x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
    x.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
    if (step) step.width = step.height = 0;
    step = src = c; sx = sy = 0; sw = c.width; sh = c.height;
  }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); ctx.imageSmoothingQuality = 'high';
  if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
  drawWatermark(ctx, w, h, s);
  if (step) step.width = step.height = 0;
  if (img.close) img.close();
  const blob = await canvasToBlob(c, type, s.iQ);
  c.width = c.height = 0;
  if (!blob) throw new Error('Could not encode image');
  return { blob, w, h, w0, h0 };
}
// "Keep each image's format": JPG, PNG and WebP stay as they are; HEIC photos become JPG; other
// formats the browser can't write (GIF, BMP, AVIF, SVG, TIFF, ICO) become PNG, which is lossless and keeps transparency.
function keepFormatType(file) {
  const e = extOf(file.name), t = file.type;
  if (t === 'image/jpeg' || ['jpg', 'jpeg', 'jfif'].includes(e) || isHeicName(file)) return 'image/jpeg';
  if (t === 'image/webp' || e === 'webp') return 'image/webp';
  return 'image/png';
}
const sizeNote = (r) => r.w !== r.w0 || r.h !== r.h0 ? r.w0 + '×' + r.h0 + ' → ' + r.w + '×' + r.h : '';

// ---------- metadata removal (lossless) ----------
// JPG, PNG and WebP are rewritten without their metadata blocks; the image data itself is copied
// byte for byte, so there is no quality loss. Other formats are re-encoded, which drops metadata too.
function readExif(tiff) { // -> { orientation, gps } from the TIFF block inside an EXIF segment
  const r = { orientation: 1, gps: false };
  if (tiff.length < 8) return r;
  const le = tiff[0] === 0x49, dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const u16 = (o) => dv.getUint16(o, le), u32 = (o) => dv.getUint32(o, le);
  try {
    const ifd = u32(4), n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12, tag = u16(e);
      if (tag === 0x0112) r.orientation = u16(e + 8);
      if (tag === 0x8825) r.gps = u32(e + 8) > 0;
    }
  } catch (e) { /* truncated EXIF: keep defaults */ }
  return r;
}
function orientationSegment(o) { // a minimal EXIF block that holds only the orientation
  const b = new Uint8Array(2 + 2 + 6 + 26);
  const dv = new DataView(b.buffer);
  dv.setUint16(0, 0xffe1); dv.setUint16(2, b.length - 2);
  b.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4);                   // "Exif\0\0"
  const t = 10;
  b.set([0x4d, 0x4d, 0, 0x2a], t); dv.setUint32(t + 4, 8);     // big-endian TIFF header, IFD at 8
  dv.setUint16(t + 8, 1);                                      // one entry
  dv.setUint16(t + 10, 0x0112); dv.setUint16(t + 12, 3); dv.setUint32(t + 14, 1); dv.setUint16(t + 18, o);
  dv.setUint32(t + 22, 0);                                     // no next IFD
  return b;
}
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
function stripJpeg(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error('not a JPEG');
  const keep = [b.subarray(0, 2)], removed = new Set();
  let orientation = 1, p = 2, end = b.length;
  while (p < b.length - 1) {
    if (b[p] !== 0xff) throw new Error('damaged JPEG');
    const m = b[p + 1];
    if (m === 0xff) { p++; continue; }                         // fill byte
    if (m === 0xd9) { end = p + 2; keep.push(b.subarray(p, end)); break; } // end of image: drop anything after it
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { keep.push(b.subarray(p, p + 2)); p += 2; continue; }
    const len = (b[p + 2] << 8) | b[p + 3], seg = b.subarray(p, p + 2 + len);
    let drop = false;
    if (m === 0xe1) {                                            // EXIF or XMP
      if (ascii(b, p + 4, 4) === 'Exif') { const x = readExif(b.subarray(p + 10, p + 2 + len)); orientation = x.orientation; if (x.gps) removed.add('GPS location'); removed.add('EXIF'); }
      else removed.add(ascii(b, p + 4, 4) === 'http' ? 'XMP' : 'APP1');
      drop = true;
    } else if (m === 0xe2) {                                     // keep the colour profile, drop the rest (MPF etc.)
      if (ascii(b, p + 4, 11) !== 'ICC_PROFILE') { drop = true; if (ascii(b, p + 4, 3) === 'MPF') removed.add('extra embedded images'); }
    } else if (m === 0xed) { drop = true; removed.add('IPTC'); }
    else if (m === 0xfe) { drop = true; removed.add('comments'); }
    else if (m >= 0xe3 && m <= 0xef && m !== 0xee) { drop = true; removed.add('maker data'); } // APP14 (Adobe) is needed for colours
    if (!drop) keep.push(seg);
    p += 2 + len;
    if (m === 0xda) {                                            // image data follows: copy up to the next real marker
      let q = p;
      while (q < b.length - 1 && !(b[q] === 0xff && b[q + 1] !== 0 && !(b[q + 1] >= 0xd0 && b[q + 1] <= 0xd7))) q++;
      keep.push(b.subarray(p, q)); p = q;
    }
  }
  if (end < b.length && b.length - end > 16) removed.add('extra embedded images');
  // Keep the photo upright: write back the orientation alone, right after SOI (and JFIF if present).
  if (orientation > 1 && orientation <= 8) {
    const at = keep.length > 1 && keep[1][1] === 0xe0 ? 2 : 1;
    keep.splice(at, 0, orientationSegment(orientation));
  }
  return { blob: new Blob(keep, { type: 'image/jpeg' }), removed };
}
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'bKGD', 'acTL', 'fcTL', 'fdAT', 'cICP', 'mDCV', 'cLLI']);
function stripPng(b) {
  if (ascii(b, 1, 3) !== 'PNG') throw new Error('not a PNG');
  const keep = [b.subarray(0, 8)], removed = new Set(), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let p = 8; p + 8 <= b.length;) {
    const len = dv.getUint32(p), type = ascii(b, p + 4, 4), next = p + 12 + len;
    if (PNG_KEEP.has(type)) keep.push(b.subarray(p, next));
    else removed.add(type === 'eXIf' ? 'EXIF' : type === 'tIME' ? 'date' : /^(tEXt|zTXt|iTXt)$/.test(type) ? 'text data' : 'extra data');
    if (type === 'IEND') break;
    p = next;
  }
  return { blob: new Blob(keep, { type: 'image/png' }), removed };
}
function stripWebp(b) {
  if (ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') throw new Error('not a WebP');
  const parts = [], removed = new Set(), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let p = 12; p + 8 <= b.length;) {
    const type = ascii(b, p, 4), len = dv.getUint32(p + 4, true), next = p + 8 + len + (len & 1);
    if (type === 'EXIF' || type === 'XMP ') removed.add(type.trim());
    else if (type === 'VP8X') { const c = b.slice(p, next); c[8] &= ~0x0c; parts.push(c); } // clear the EXIF/XMP flags
    else parts.push(b.subarray(p, Math.min(next, b.length)));
    p = next;
  }
  const size = parts.reduce((n, x) => n + x.length, 4), head = new Uint8Array(12);
  head.set(b.subarray(0, 12)); new DataView(head.buffer).setUint32(4, size, true);
  return { blob: new Blob([head, ...parts], { type: 'image/webp' }), removed };
}
async function stripMetadata(it, s) {
  const f = it.file, e = extOf(f.name), t = f.type;
  const kind = t === 'image/jpeg' || ['jpg', 'jpeg', 'jfif'].includes(e) ? 'jpg' : t === 'image/png' || e === 'png' ? 'png' : t === 'image/webp' || e === 'webp' ? 'webp' : null;
  if (kind) {
    const b = new Uint8Array(await f.arrayBuffer());
    const { blob, removed } = { jpg: stripJpeg, png: stripPng, webp: stripWebp }[kind](b);
    const list = [...removed]; if (list.includes('GPS location')) list.splice(list.indexOf('GPS location'), 1), list.unshift('GPS location');
    it.note = list.length ? 'Removed ' + list.join(', ') + ' · ' + fmtSize(f.size - blob.size) + ' smaller' : 'No metadata found · image unchanged';
    await emit(it, f.name, blob);
    return;
  }
  // Formats with no lossless path (HEIC, AVIF, TIFF, GIF, BMP…): re-encoding keeps only the pixels.
  const type = keepFormatType(f);
  const { blob } = await imageToCanvasBlob(f, { ...s, iMode: 'none', iQ: 0.92, wKind: 'none' }, type, it);
  const ext = IMG_LABEL[blob.type].toLowerCase();
  it.note = 'Done · saved as ' + ext.toUpperCase() + ' with no metadata';
  await emit(it, baseOf(f.name) + '.' + ext, blob);
}

// ---------- watermark ----------
let wmLogo = null; // decoded logo image, chosen once for the whole batch
function drawWatermark(ctx, w, h, s) {
  if (s.wKind === 'none' || (s.wKind === 'text' && !s.wText.trim()) || (s.wKind === 'logo' && !wmLogo)) return;
  const u = Math.sqrt(w * h), size = u * s.wSize, margin = Math.round(u * 0.03);
  ctx.save();
  ctx.globalAlpha = s.wOp;
  let mw, mh, paint;
  if (s.wKind === 'text') {
    ctx.font = '700 ' + Math.max(8, Math.round(size)) + 'px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
    ctx.textBaseline = 'top';
    mw = ctx.measureText(s.wText).width; mh = Math.round(size * 1.15);
    paint = (x, y) => {
      ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = Math.max(2, size * 0.12); ctx.shadowOffsetY = Math.max(1, size * 0.04);
      ctx.fillStyle = '#fff'; ctx.fillText(s.wText, x, y + size * 0.05);
    };
  } else {
    const lw = wmLogo.width || wmLogo.naturalWidth, lh = wmLogo.height || wmLogo.naturalHeight;
    mw = Math.max(4, Math.round(size * 4)); mh = Math.round(mw * lh / lw);
    if (mh > h * 0.5) { mh = Math.round(h * 0.5); mw = Math.round(mh * lw / lh); }
    ctx.imageSmoothingQuality = 'high';
    paint = (x, y) => ctx.drawImage(wmLogo, x, y, mw, mh);
  }
  if (s.wPos === 'tile') {
    ctx.translate(w / 2, h / 2); ctx.rotate(-Math.PI / 6);
    const sx = mw + size * 3, sy = mh + size * 3, r = Math.hypot(w, h) / 2;
    for (let y = -r; y < r; y += sy) for (let x = -r + ((Math.round((y + r) / sy) % 2) * sx) / 2; x < r; x += sx) paint(x, y);
  } else {
    const x = s.wPos === 'c' ? (w - mw) / 2 : s.wPos.endsWith('l') ? margin : w - margin - mw;
    const y = s.wPos === 'c' ? (h - mh) / 2 : s.wPos.startsWith('t') ? margin : h - margin - mh;
    paint(Math.round(x), Math.round(y));
  }
  ctx.restore();
}

async function processImage(it, s) {
  const name = baseOf(it.file.name);
  if (s.iFmt === 'strip') return stripMetadata(it, s);
  if (s.iFmt === 'pdf-each') {
    const r = await imageToCanvasBlob(it.file, s, 'image/jpeg', it), { blob, w, h } = r;
    if (!it.note && sizeNote(r)) it.note = 'Done · ' + sizeNote(r);
    const d = await PDFLib.PDFDocument.create();
    const img = await d.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    const pw = w * 0.75, ph = h * 0.75;
    d.addPage([pw, ph]).drawImage(img, { x: 0, y: 0, width: pw, height: ph });
    await emit(it, name + '.pdf', new Blob([await d.save()], { type: 'application/pdf' }));
    return;
  }
  const type = s.iFmt === 'keep' ? keepFormatType(it.file) : { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[s.iFmt];
  const r = await imageToCanvasBlob(it.file, s, type, it), { blob } = r;
  const ext = blob.type === 'image/webp' ? 'webp' : blob.type === 'image/png' ? 'png' : 'jpg';
  const wanted = type.split('/')[1].replace('jpeg', 'jpg');
  const notes = [];
  if (!it.note && sizeNote(r)) notes.push(sizeNote(r));
  if (ext !== wanted) notes.push('saved as ' + ext.toUpperCase() + ' (browser can’t write ' + wanted.toUpperCase() + ')');
  else if (s.iFmt === 'keep' && !['jpg', 'jpeg', 'jfif', 'png', 'webp'].includes(extOf(it.file.name))) notes.push('saved as ' + ext.toUpperCase());
  if (notes.length) it.note = 'Done · ' + notes.join(' · ');
  await emit(it, name + '.' + ext, blob);
}
async function combineImages(list, s) {
  const d = await PDFLib.PDFDocument.create();
  for (const it of list) {
    if (stopRequested) { it.status = 'cancelled'; updateRow(it); continue; }
    it.status = 'running'; updateRow(it);
    try {
      const { blob, w, h } = await imageToCanvasBlob(it.file, s, 'image/jpeg', it);
      const img = await d.embedJpg(new Uint8Array(await blob.arrayBuffer()));
      const pw = w * 0.75, ph = h * 0.75;
      d.addPage([pw, ph]).drawImage(img, { x: 0, y: 0, width: pw, height: ph });
      it.status = 'done'; it.note = it.note || 'Added to images.pdf';
    } catch (e) { it.status = 'error'; it.error = String(e.message || e); }
    updateRow(it); updateCounts();
  }
  if (stopRequested || !d.getPageCount()) return;
  await emit(null, 'images.pdf', new Blob([await d.save()], { type: 'application/pdf' }));
}

// ---------- orchestration ----------
async function guard(it, fn) {
  it.status = 'running'; it.progress = 0; it.error = null; it.note = null; updateRow(it); updateCounts();
  try {
    await fn();
    it.status = stopRequested && it.progress < 1 && !it.outputs.length ? 'cancelled' : 'done';
    return true;
  } catch (e) {
    if (stopRequested) it.status = 'cancelled';
    else { it.status = 'error'; it.error = String((e && e.message) || e); console.error(e); }
    return false;
  } finally { updateRow(it); updateCounts(); }
}
async function start() {
  if (running) return;
  const s = settings();
  const todo = items.filter((i) => i.status !== 'done');
  if (!todo.length) return;
  running = true; stopRequested = false;
  todo.forEach((i) => { i.status = 'queued'; i.progress = 0; i.error = null; i.note = null; updateRow(i); });
  updateCounts();
  const media = todo.filter((i) => i.kind === 'media');
  const pdfs = todo.filter((i) => i.kind === 'pdf');
  const imgs = todo.filter((i) => i.kind === 'image');
  const files = todo.filter((i) => i.kind === 'file');
  const joinList = s.mJoin ? items.filter((i) => i.kind === 'media' && i.sub === 'audio') : [];
  const joining = joinList.length > 1 && joinList.some((i) => todo.includes(i));
  const pool = joining ? media.filter((i) => !joinList.includes(i)) : media;
  const t0 = performance.now();
  const fail = (list, e) => list.forEach((i) => { i.status = 'error'; i.error = e.message; updateRow(i); });
  const docsTask = (async () => {
    if (pdfs.length) {
      try { await loadPdfLibs(s.pAction === 'images' || s.pAction === 'compress'); } catch (e) { fail(pdfs, e); return; }
      if (s.pAction === 'merge') await mergePdfs(pdfs);
      else for (const it of pdfs) { if (stopRequested) break; await guard(it, () => processPdf(it, s)); }
    }
    if (imgs.length) {
      if (s.iFmt.startsWith('pdf')) { try { await loadPdfLibs(false); } catch (e) { fail(imgs, e); return; } }
      if (s.iFmt === 'pdf-one') await combineImages(imgs, s);
      else for (const it of imgs) { if (stopRequested) break; await guard(it, () => processImage(it, s)); }
    }
    if (files.length) {
      const names = renameAll(s);
      for (const it of files) { if (stopRequested) break; await guard(it, () => emit(it, names.get(it), it.file)); }
    }
  })();
  const mediaTask = (async () => {
    if (pool.length) await runMediaPool(pool, s);
    // Joining re-reads every audio file in the queue, including ones already done on their own.
    if (joining && !stopRequested) await joinAudio(joinList, s);
  })().catch((e) => {
    media.filter((i) => i.status === 'queued').forEach((i) => { i.status = 'error'; i.error = 'Media engine failed to load: ' + e.message; updateRow(i); });
  });
  await Promise.all([docsTask, mediaTask]);
  items.filter((i) => i.status === 'queued').forEach((i) => { i.status = 'cancelled'; updateRow(i); });
  running = false;
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  const ok = todo.filter((i) => i.status === 'done').length;
  setEngine(stopRequested ? 'Stopped.' : 'Finished ' + ok + ' of ' + todo.length + ' in ' + secs + ' s.');
  updateCounts();
}
$('startBtn').onclick = start;
$('stopBtn').onclick = () => {
  stopRequested = true;
  slots.forEach((sl) => sl.kill()); extraSlots.forEach((sl) => sl.kill());
  activeConversions.forEach((c) => c.cancel().catch(() => {}));
  setEngine('Stopping…');
};
function freeOutputs() {
  allOutputs().forEach((o) => o.url && URL.revokeObjectURL(o.url));
  usedNames.clear();
  batchOutputs = []; renderBatch();
}
$('resetBtn').onclick = () => {
  freeOutputs();
  items.forEach((i) => { i.status = 'queued'; i.progress = 0; i.outputs = []; i.error = null; i.note = null; });
  renderList(); setEngine('');
};
$('clearBtn').onclick = () => { freeOutputs(); items.forEach(freeThumb); items = []; renderList(); setEngine(''); };
$('zipBtn').onclick = async () => {
  const all = allOutputs().filter((o) => o.blob);
  if (!all.length) return;
  $('zipBtn').disabled = true;
  try {
    await loadScript(LIB.jszip);
    const zip = new JSZip();
    all.forEach((o) => zip.file(o.name, o.blob));
    // STORE = no recompression: media and images are already compressed, so this is much faster.
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE', streamFiles: true },
      (m) => setEngine('Packing ZIP… ' + Math.round(m.percent) + '%'));
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'batchconv.zip'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    setEngine('ZIP ready · ' + fmtSize(blob.size));
  } catch (e) { setEngine('Could not build the ZIP: ' + e.message); }
  updateCounts();
};
window.addEventListener('beforeunload', (e) => { if (running) { e.preventDefault(); e.returnValue = ''; } });
// Show what the security policy blocks, so a regression is visible during development.
document.addEventListener('securitypolicyviolation', (e) => console.warn('CSP blocked', e.blockedURI, e.violatedDirective));
renderList(); setEngine('');
