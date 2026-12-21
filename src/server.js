import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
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

  if (req.method === 'GET' && url.pathname === '/') {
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

  if (req.method === 'GET' && url.pathname === '/api/defaults') {
    sendJson(res, 200, {
      out: path.resolve(ROOT_DIR, DEFAULTS.out),
      maxPages: DEFAULTS.maxPages,
      concurrency: DEFAULTS.concurrency,
      maxDepth: Number.isFinite(DEFAULTS.maxDepth) ? DEFAULTS.maxDepth : '',
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/browse-folder') {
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

  if (req.method === 'POST' && url.pathname === '/api/grab') {
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    const targetUrl = String(payload.url || '').trim();
    const outDir = String(payload.out || '').trim() || path.resolve(ROOT_DIR, DEFAULTS.out);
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

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

if (!process.env.VERCEL && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Website Grabber UI running at http://localhost:${PORT}`);
  });
}
