#!/usr/bin/env node
/*
  StatusPro server
  ----------------
  Does the real downloading for TikTok / Instagram / Facebook / YouTube links
  (browsers can't fetch those sites directly) and serves the app (index.html).

  Needs : Node 18+, yt-dlp and ffmpeg on PATH
  Run   : node server.js            -> open http://localhost:3000
  Phone : open the "Network" URL it prints, on the same Wi-Fi
  Env   : PORT, YTDLP_PATH, COOKIES_FILE (cookies.txt for login-only IG/FB posts), DOWNLOAD_DIR
*/
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { Readable } = require('stream');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const COOKIES = process.env.COOKIES_FILE || '';
const JS_RUNTIME = process.env.JS_RUNTIME || ''; // e.g. "node" (the Dockerfile sets this)
const ROOT = __dirname;
const WORK = process.env.DOWNLOAD_DIR || path.join(ROOT, 'downloads');
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
fs.mkdirSync(WORK, { recursive: true });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
};
const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.ts': 'video/mp2t', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.opus': 'audio/ogg', '.ogg': 'audio/ogg',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
};
const OUT_EXT = new Set(Object.keys(MIME));

/* ---------- link validation (only these sites are ever fetched) ---------- */
const ALLOWED = {
  tiktok: ['tiktok.com'],
  instagram: ['instagram.com'],
  facebook: ['facebook.com', 'fb.watch', 'fb.com'],
  youtube: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
};
function platformOf(u) {
  let h;
  try { h = new URL(u).hostname.toLowerCase(); } catch { return null; }
  for (const [p, doms] of Object.entries(ALLOWED)) if (doms.some(d => h === d || h.endsWith('.' + d))) return p;
  return null;
}
function cleanUrl(raw) {
  const m = String(raw || '').match(/https?:\/\/[^\s<>"']+/i);
  if (!m) return null;
  try {
    const u = new URL(m[0].replace(/[),.;]+$/, ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

/* ---------- helpers ---------- */
const json = (res, code, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b), 'Cache-Control': 'no-store', ...CORS });
  res.end(b);
};
function readBody(req, limit = 1e5) {
  return new Promise((ok, bad) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > limit) { req.destroy(); bad(new Error('Request too large')); } });
    req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { bad(new Error('Bad JSON')); } });
    req.on('error', bad);
  });
}
function lastErrorLine(err) {
  const lines = String(err || '').split('\n').map(s => s.trim()).filter(Boolean).reverse();
  const e = lines.find(s => /^ERROR/i.test(s)) || lines[0] || 'Download failed';
  return e.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/i, '').slice(0, 300);
}
const rmDir = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} };
function dirSize(d) {
  try { return fs.readdirSync(d).reduce((n, f) => { try { return n + fs.statSync(path.join(d, f)).size; } catch { return n; } }, 0); } catch { return 0; }
}
function baseArgs() {
  const a = ['--no-playlist', '--no-warnings', '--no-colors', '--ignore-config'];
  if (JS_RUNTIME) a.push('--js-runtimes', JS_RUNTIME); // YouTube needs a JS runtime; yt-dlp only enables deno by default
  if (COOKIES) a.push('--cookies', COOKIES);
  return a;
}
function runYtdlp(args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('Timed out reading that link')); }, timeout);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(new Error(e.code === 'ENOENT' ? 'yt-dlp is not installed on the server' : e.message)); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(lastErrorLine(err))); });
  });
}

/* ---------- health ---------- */
let healthCache = { t: 0, v: null };
function health() {
  if (Date.now() - healthCache.t < 30000 && healthCache.v) return healthCache.v;
  const y = spawnSync(YTDLP, ['--version'], { encoding: 'utf8' });
  const f = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  healthCache = { t: Date.now(), v: { ok: true, ytdlp: y.status === 0 ? String(y.stdout).trim() : null, ffmpeg: f.status === 0 } };
  return healthCache.v;
}

/* ---------- tokens (thumbnail / preview proxy; only URLs yt-dlp itself returned) ---------- */
const tokens = new Map();
function putToken(url, headers, type) {
  const t = crypto.randomBytes(9).toString('hex');
  tokens.set(t, { url, headers: headers || {}, type, exp: Date.now() + 3600e3 });
  return t;
}
async function proxy(req, res, entry) {
  try {
    const h = { 'User-Agent': UA, ...entry.headers };
    delete h['Accept-Encoding']; delete h['accept-encoding'];
    if (req.headers.range) h.Range = req.headers.range;
    const r = await fetch(entry.url, { headers: h, redirect: 'follow' });
    const out = { ...CORS, 'Content-Type': r.headers.get('content-type') || entry.type, 'Cache-Control': 'private, max-age=600' };
    for (const k of ['content-length', 'content-range', 'accept-ranges']) { const v = r.headers.get(k); if (v) out[k] = v; }
    res.writeHead(r.status, out);
    if (!r.body) return res.end();
    const rs = Readable.fromWeb(r.body);
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  } catch {
    if (!res.headersSent) res.writeHead(502, CORS);
    res.end();
  }
}

/* ---------- info ---------- */
const infoCache = new Map();
async function getInfo(url) {
  const hit = infoCache.get(url);
  if (hit && Date.now() - hit.t < 600e3) return hit.data;
  const j = JSON.parse(await runYtdlp([...baseArgs(), '-J', url]));
  const info = j.entries && j.entries.length ? j.entries[0] : j;
  const fmts = info.formats || [];
  const heights = [...new Set(fmts.filter(f => f.vcodec && f.vcodec !== 'none' && f.height).map(f => f.height))].sort((a, b) => b - a);
  const pv = fmts
    .filter(f => f.url && f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && /^https?$/.test(f.protocol || '') && (f.ext === 'mp4' || f.ext === 'webm') && (!f.height || f.height <= 720))
    .sort((a, b) => (b.height || 0) - (a.height || 0))[0];
  const thumbUrl = info.thumbnail || ((info.thumbnails || []).slice(-1)[0] || {}).url || '';
  const data = {
    url,
    platform: platformOf(url),
    title: info.title || 'Video',
    uploader: info.uploader || info.channel || '',
    duration: info.duration || 0,
    isLive: !!info.is_live,
    heights: heights.slice(0, 10),
    thumbnail: thumbUrl ? '/api/thumb/' + putToken(thumbUrl, {}, 'image/jpeg') : '',
    previewUrl: pv ? '/api/preview/' + putToken(pv.url, pv.http_headers, 'video/mp4') : '',
  };
  infoCache.set(url, { t: Date.now(), data });
  return data;
}

/* ---------- jobs (any number run at the same time) ---------- */
const jobs = new Map();
function formatArgs(q) {
  if (q === 'audio') return ['-x', '--audio-format', 'mp3', '--audio-quality', '0'];
  const h = parseInt(q, 10);
  const sel = h ? `bv*[height<=${h}]+ba/b[height<=${h}]/b` : 'bv*+ba/b';
  // h264/aac first so the file plays in every phone gallery; TikTok's clean (non-watermarked) stream outranks the watermarked one by default
  return ['-f', sel, '-S', 'vcodec:h264,res,acodec:aac', '--merge-output-format', 'mp4'];
}
function pickOutput(dir) {
  let files;
  try { files = fs.readdirSync(dir); } catch { return null; }
  const stat = f => { const p = path.join(dir, f); return { p, size: fs.statSync(p).size }; };
  let done = files.filter(f => OUT_EXT.has(path.extname(f).toLowerCase())).map(stat).filter(x => x.size > 0);
  if (!done.length) {
    const parts = files.filter(f => f.endsWith('.part')).map(stat).filter(x => x.size > 0).sort((a, b) => b.size - a.size);
    if (parts[0]) {
      const np = parts[0].p.slice(0, -5);
      try { fs.renameSync(parts[0].p, np); done = [{ p: np, size: parts[0].size }]; } catch {}
    }
  }
  done.sort((a, b) => b.size - a.size);
  return done[0] || null;
}
function remuxTs(f, cb) {
  const out = f.p.replace(/\.ts$/i, '.mp4');
  const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', f.p, '-c', 'copy', '-movflags', '+faststart', out], { stdio: 'ignore' });
  p.on('error', () => cb(f));
  p.on('close', code => {
    if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) { try { fs.unlinkSync(f.p); } catch {} cb({ p: out, size: fs.statSync(out).size }); }
    else cb(f);
  });
}
function onLine(job, line) {
  if (line.startsWith('PROG|')) {
    const [, pc, sp, eta] = line.split('|');
    const pct = parseFloat(pc);
    job.speed = (sp || '').trim().replace(/^Unknown.*/i, '');
    job.eta = (eta || '').trim().replace(/^Unknown.*/i, '');
    if (!isNaN(pct)) {
      const all = ((Math.max(1, job.part) - 1) * 100 + pct) / job.parts;
      job.progress = Math.max(job.progress, Math.min(99, all));
    }
    if (job.status === 'starting') job.status = 'downloading';
    return;
  }
  let m = line.match(/Downloading \d+ format\(s\):\s*(\S+)/);
  if (m) job.parts = m[1].split('+').length;
  if (/^\[download\] Destination:/.test(line)) job.part++;
  if (/^\[(Merger|ExtractAudio|VideoRemuxer|VideoConvertor|Fixup\w*)\]/.test(line)) { job.status = 'processing'; job.progress = Math.max(job.progress, 99); }
}
function startJob(url, quality) {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(WORK, id);
  fs.mkdirSync(dir, { recursive: true });
  const cached = infoCache.get(url);
  const job = {
    id, dir, url, quality, status: 'starting', progress: 0, speed: '', eta: '', title: cached ? cached.data.title : '',
    file: null, filename: '', size: 0, error: '', isLive: !!(cached && cached.data.isLive),
    startedAt: Date.now(), proc: null, stopped: false, cancelled: false, part: 0, parts: 1,
  };
  jobs.set(id, job);
  const args = [
    ...baseArgs(), '--newline', '--progress',
    '--progress-template', 'download:PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
    '-o', path.join(dir, '%(title).80B [%(id)s].%(ext)s'), '--windows-filenames',
    ...formatArgs(quality),
  ];
  if (job.isLive) args.push('--hls-use-mpegts');
  args.push(url);

  let errBuf = '', buf = '';
  const p = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  job.proc = p;
  p.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { onLine(job, buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
  });
  p.stderr.on('data', d => { errBuf = (errBuf + d).slice(-8000); });
  p.on('error', e => {
    job.proc = null; job.status = 'error';
    job.error = e.code === 'ENOENT' ? 'yt-dlp is not installed on the server' : e.message;
  });
  p.on('close', code => {
    if (job.status === 'error') return;
    job.proc = null;
    if (job.cancelled) { job.status = 'cancelled'; rmDir(dir); return; }
    const f = pickOutput(dir);
    if (!f || (code !== 0 && !job.stopped)) {
      job.status = 'error';
      job.error = !f && job.stopped ? 'Nothing was recorded yet' : lastErrorLine(errBuf);
      return;
    }
    const fin = x => {
      job.file = x.p; job.size = x.size; job.filename = path.basename(x.p);
      if (!job.title) job.title = path.basename(x.p, path.extname(x.p)).replace(/ \[[^\]]+\]$/, '');
      job.status = 'done'; job.progress = 100;
    };
    if (/\.ts$/i.test(f.p)) { job.status = 'processing'; remuxTs(f, fin); } else fin(f);
  });
  return job;
}
function stopJob(job) {
  if (!job.proc) return;
  job.stopped = true;
  if (!job.isLive) job.cancelled = true;
  try { job.proc.kill('SIGINT'); } catch {}
  setTimeout(() => { try { if (job.proc) job.proc.kill('SIGKILL'); } catch {} }, 8000);
}
function removeJob(job) {
  try { if (job.proc) job.proc.kill('SIGKILL'); } catch {}
  rmDir(job.dir);
  jobs.delete(job.id);
}
function pub(j) {
  let size = j.size, status = j.status;
  if (j.proc && j.isLive) { size = dirSize(j.dir); status = size > 0 ? 'recording' : 'starting'; }
  return {
    id: j.id, status, progress: Math.round(j.progress * 10) / 10, speed: j.speed, eta: j.eta, title: j.title,
    filename: j.filename, size, error: j.error, isLive: j.isLive, elapsed: Math.round((Date.now() - j.startedAt) / 1000),
  };
}

/* ---------- file serving with Range (seekable video) ---------- */
function serveFile(req, res, file, name) {
  const size = fs.statSync(file).size;
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', ...CORS,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  let start = 0, end = size - 1, code = 200;
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1] === '') start = Math.max(0, size - parseInt(m[2], 10));
    else { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), size - 1); }
    if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...CORS }); return res.end(); }
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD') return res.end();
  const rs = fs.createReadStream(file, { start, end });
  rs.on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

/* ---------- http ---------- */
const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: 'Bad request' }); }
  const p = u.pathname;
  let m;
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const b = fs.readFileSync(path.join(ROOT, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(b);
    }
    if (p === '/api/health') return json(res, 200, health());

    if (p === '/api/info') {
      const url = cleanUrl(u.searchParams.get('url'));
      if (!url || !platformOf(url)) return json(res, 400, { error: 'Unsupported link - paste a TikTok, Instagram, Facebook or YouTube link.' });
      try { return json(res, 200, await getInfo(url)); } catch (e) { return json(res, 502, { error: e.message }); }
    }

    if ((m = p.match(/^\/api\/(thumb|preview)\/([a-f0-9]+)$/))) {
      const t = tokens.get(m[2]);
      if (!t) { res.writeHead(404, CORS); return res.end(); }
      return proxy(req, res, t);
    }

    if (p === '/api/jobs' && req.method === 'POST') {
      const body = await readBody(req);
      const url = cleanUrl(body.url);
      if (!url || !platformOf(url)) return json(res, 400, { error: 'Unsupported link' });
      const q = String(body.quality || 'best');
      if (!/^(best|audio|\d{3,4})$/.test(q)) return json(res, 400, { error: 'Bad quality' });
      return json(res, 200, pub(startJob(url, q)));
    }

    if ((m = p.match(/^\/api\/jobs\/([a-f0-9]+)(\/stop)?$/))) {
      const job = jobs.get(m[1]);
      if (!job) return json(res, 404, { error: 'Job not found (the server may have restarted)' });
      if (m[2] && req.method === 'POST') { stopJob(job); return json(res, 200, pub(job)); }
      if (req.method === 'DELETE') { removeJob(job); return json(res, 200, { ok: true }); }
      return json(res, 200, pub(job));
    }

    if ((m = p.match(/^\/api\/file\/([a-f0-9]+)$/))) {
      const job = jobs.get(m[1]);
      if (!job || job.status !== 'done' || !job.file || !fs.existsSync(job.file)) return json(res, 404, { error: 'File not ready' });
      return serveFile(req, res, job.file, job.filename);
    }

    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message || 'Server error' });
    else res.end();
  }
});

/* ---------- housekeeping ---------- */
setInterval(() => {
  const now = Date.now();
  for (const [k, t] of tokens) if (t.exp < now) tokens.delete(k);
  for (const [k, c] of infoCache) if (now - c.t > 600e3) infoCache.delete(k);
  for (const j of jobs.values()) if (!j.proc && now - j.startedAt > 2 * 3600e3) removeJob(j);
}, 60000).unref();
process.on('SIGINT', () => { for (const j of jobs.values()) { try { if (j.proc) j.proc.kill('SIGINT'); } catch {} } setTimeout(() => process.exit(0), 600); });

server.listen(PORT, '0.0.0.0', () => {
  const h = health();
  console.log('\n  StatusPro server running');
  console.log('  Local   : http://localhost:' + PORT);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log('  Network : http://' + i.address + ':' + PORT + '   (open this on your phone)');
  console.log('  yt-dlp  : ' + (h.ytdlp || 'NOT FOUND - install it: https://github.com/yt-dlp/yt-dlp'));
  console.log('  ffmpeg  : ' + (h.ffmpeg ? 'ok' : 'NOT FOUND - needed for HD merging and live recording') + '\n');
});
