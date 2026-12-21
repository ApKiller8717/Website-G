import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Grabber, DEFAULTS } from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_INDEX = path.join(ROOT_DIR, 'public', 'index.html');
const PORT = Number(process.env.PORT) || 3456;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function pickFolderWindows() {
  return new Promise((resolve, reject) => {
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dialog.Description = "Select folder to save grabbed website"',
      '$dialog.ShowNewFolderButton = $true',
      'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }',
    ].join('; ');

    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout.trim());
    });
  });
}

function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

export async function handleRequest(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;
  const action = url.searchParams.get('action');

  if (req.method === 'GET' && !action && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = await fs.readFile(PUBLIC_INDEX, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Failed to load UI: ${err.message}`);
    }
    return;
  }

  if (req.method === 'GET' && (action === 'defaults' || pathname.endsWith('/defaults'))) {
    const isCloud = Boolean(process.env.VERCEL);
    sendJson(res, 200, {
      isCloud,
      out: isCloud ? '/tmp/grabbed_sites' : path.resolve(ROOT_DIR, DEFAULTS.out),
      maxPages: DEFAULTS.maxPages,
      concurrency: DEFAULTS.concurrency,
      maxDepth: Number.isFinite(DEFAULTS.maxDepth) ? DEFAULTS.maxDepth : '',
    });
    return;
  }

  if (req.method === 'POST' && (action === 'browse-folder' || pathname.endsWith('/browse-folder'))) {
    if (process.platform !== 'win32') {
      sendJson(res, 400, { error: 'Native folder picker is only supported on Windows.' });
      return;
    }
    try {
      const selectedPath = await pickFolderWindows();
      sendJson(res, 200, { path: selectedPath || null });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && (action === 'grab' || pathname.endsWith('/grab'))) {
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    const targetUrl = String(payload.url || '').trim();
    const defaultOut = process.env.VERCEL ? '/tmp/grabbed_sites' : path.resolve(ROOT_DIR, DEFAULTS.out);
    const outDir = process.env.VERCEL ? defaultOut : (String(payload.out || '').trim() || defaultOut);
    if (!targetUrl) {
      sendJson(res, 400, { error: 'Website URL is required' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const sendEvent = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const logger = {
      info: (msg) => sendEvent('log', { level: 'info', msg }),
      warn: (msg) => sendEvent('log', { level: 'warn', msg }),
      error: (msg) => sendEvent('log', { level: 'error', msg }),
      ok: (msg) => sendEvent('log', { level: 'ok', msg }),
    };

    try {
      const headers = {};
      if (payload.cookie && String(payload.cookie).trim()) {
        headers.cookie = String(payload.cookie).trim();
      }
      if (payload.authHeader && String(payload.authHeader).trim()) {
        headers.authorization = String(payload.authHeader).trim();
      }

      const options = {
        url: targetUrl,
        out: outDir,
        maxPages: Infinity,
        maxDepth: Infinity,
        concurrency: 6,
        headers,
        logger,
      };

      const grabber = new Grabber(options);
      const report = await grabber.run();

      const breakdown = { pages: [], images: [], css: [], js: [], other: [] };
      const imgExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.avif', '.bmp']);
      const jsExts = new Set(['.js', '.mjs', '.cjs']);

      for (const [localPath, entry] of grabber.saved.entries()) {
        const ext = path.extname(localPath.split('?')[0]).toLowerCase();
        const item = { path: localPath, url: entry.url };
        if (entry.type === 'page') breakdown.pages.push(item);
        else if (entry.type === 'css' || ext === '.css') breakdown.css.push(item);
        else if (jsExts.has(ext)) breakdown.js.push(item);
        else if (imgExts.has(ext)) breakdown.images.push(item);
        else breakdown.other.push(item);
      }

      sendEvent('done', { ...report, breakdown });
    } catch (err) {
      sendEvent('error', { message: err.message || String(err) });
    } finally {
      res.end();
    }
    return;
  }

  if (req.method === 'GET' && (action === 'download-zip' || pathname.endsWith('/download-zip'))) {
    const dir = url.searchParams.get('dir');
    if (!dir) {
      sendJson(res, 400, { error: 'Missing dir parameter' });
      return;
    }
    try {
      const resolvedDir = path.resolve(dir);
      const zipBuf = await createZipBuffer(resolvedDir);
      const zipName = `${path.basename(resolvedDir) || 'website'}.zip`;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${zipName}"`,
        'Content-Length': zipBuf.length,
        'Cache-Control': 'no-store',
      });
      res.end(zipBuf, () => {
        if (process.env.VERCEL) {
          fs.rm(resolvedDir, { recursive: true, force: true }).catch(() => {});
        }
      });
    } catch (err) {
      sendJson(res, 500, { error: `Failed to create ZIP: ${err.message}` });
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

async function createZipBuffer(rootDir) {
  const files = [];
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) files.push(full);
    }
  }
  await walk(rootDir);

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const nameBuf = Buffer.from(rel, 'utf8');
    const raw = await fs.readFile(file);
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

if (!process.env.VERCEL && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Website Grabber UI running at http://localhost:${PORT}`);
  });
}
