// Local dev server: builds the site, then serves dist/ at http://localhost:5173
// Binds to 127.0.0.1 only, so other devices on your network cannot reach it.
const http = require('http');
const fs = require('fs');
const path = require('path');
require('./build.js')();

const root = path.resolve(__dirname, 'dist');
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
  '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8',
};
const headers = (type) => ({
  'Content-Type': type,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  // Cross-origin isolation: unlocks SharedArrayBuffer, which the multi-threaded video engine needs.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  let file = path.resolve(root, '.' + path.posix.normalize(p));
  if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  if (path.relative(root, file).split(path.sep).some((seg) => seg.startsWith('.'))) { res.writeHead(404); return res.end(); }
  try {
    if (fs.statSync(file).isDirectory()) {
      // Clean URLs: /mov-to-mp4 -> /mov-to-mp4/ -> /mov-to-mp4/index.html
      if (!p.endsWith('/')) { res.writeHead(301, { Location: p + '/' }); return res.end(); }
      file = path.join(file, 'index.html');
    }
  } catch { /* falls through to 404 below */ }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, headers(types['.html']));
      return res.end(fs.existsSync(path.join(root, '404.html')) ? fs.readFileSync(path.join(root, '404.html')) : 'Not found');
    }
    res.writeHead(200, headers(types[path.extname(file)] || 'application/octet-stream'));
    res.end(data);
  });
}).listen(5173, '127.0.0.1', () => console.log('Serving dist/ on http://localhost:5173'));
