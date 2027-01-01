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
        maxSizeMB: Infinity,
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

      const format = ['html', 'react', 'wordpress'].includes(payload.format) ? payload.format : 'html';
      if (format !== 'html') {
        logger.info(`Converting grabbed site to ${format.toUpperCase()} format...`);
        await convertExportFormat(report.outDir, format, logger);
      }
      await writeGrabReadme(report.outDir, report, format, breakdown);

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

async function convertExportFormat(outDir, format, logger) {
  const indexHtmlPath = path.join(outDir, 'index.html');
  let html = '';
  try {
    html = await fs.readFile(indexHtmlPath, 'utf8');
  } catch {
    logger?.warn?.('No index.html found to convert; keeping raw files.');
    return;
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const siteTitle = titleMatch ? titleMatch[1].trim() : 'Grabbed Website';
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyContent = bodyMatch ? bodyMatch[1] : html;
  const headMatch = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  const headContent = headMatch ? headMatch[1] : '';

  if (format === 'react') {
    const publicDir = path.join(outDir, 'public');
    const srcDir = path.join(outDir, 'src');
    await fs.mkdir(publicDir, { recursive: true });
    await fs.mkdir(srcDir, { recursive: true });

    // Move existing grabbed files/folders into public/
    const entries = await fs.readdir(outDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.name === 'public' || e.name === 'src') continue;
      await fs.rename(path.join(outDir, e.name), path.join(publicDir, e.name));
    }

    await fs.writeFile(
      path.join(outDir, 'package.json'),
      JSON.stringify(
        {
          name: 'grabbed-react-app',
          private: true,
          version: '1.0.0',
          type: 'module',
          scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
          dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' },
          devDependencies: { '@vitejs/plugin-react': '^4.3.1', vite: '^5.4.0' },
        },
        null,
        2
      )
    );

    await fs.writeFile(
      path.join(outDir, 'vite.config.js'),
      `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({ plugins: [react()] });\n`
    );

    await fs.writeFile(
      path.join(outDir, 'index.html'),
      `<!DOCTYPE html>\n<html lang="en">\n<head>\n${headContent}\n</head>\n<body>\n  <div id="root"></div>\n  <script type="module" src="/src/main.jsx"></script>\n</body>\n</html>\n`
    );

    await fs.writeFile(
      path.join(srcDir, 'main.jsx'),
      `import React from 'react';\nimport ReactDOM from 'react-dom/client';\nimport App from './App.jsx';\n\nReactDOM.createRoot(document.getElementById('root')).render(<App />);\n`
    );

    const escapedBody = JSON.stringify(bodyContent);
    await fs.writeFile(
      path.join(srcDir, 'App.jsx'),
      `import React from 'react';\n\nconst PAGE_HTML = ${escapedBody};\n\nexport default function App() {\n  return <div dangerouslySetInnerHTML={{ __html: PAGE_HTML }} />;\n}\n`
    );
    logger?.ok?.('Converted to React (Vite) project!');
  } else if (format === 'wordpress') {
    await fs.writeFile(
      path.join(outDir, 'style.css'),
      `/*\nTheme Name: ${siteTitle}\nDescription: Converted from grabbed website\nVersion: 1.0.0\n*/\n`
    );

    await fs.writeFile(
      path.join(outDir, 'functions.php'),
      `<?php\nfunction grabbed_theme_setup() {\n  add_theme_support('title-tag');\n}\nadd_action('after_setup_theme', 'grabbed_theme_setup');\n`
    );

    await fs.writeFile(
      path.join(outDir, 'index.php'),
      `<?php /* Grabbed WordPress Theme */ ?>\n<!DOCTYPE html>\n<html <?php language_attributes(); ?>>\n<head>\n  <meta charset="<?php bloginfo('charset'); ?>">\n  <?php wp_head(); ?>\n  ${headContent}\n</head>\n<body <?php body_class(); ?>>\n  ${bodyContent}\n  <?php wp_footer(); ?>\n</body>\n</html>\n`
    );
    logger?.ok?.('Converted to WordPress Theme (style.css, index.php, functions.php)!');
  }
}

async function writeGrabReadme(outDir, report, format, breakdown) {
  const fonts = new Set();
  const colors = new Set();

  try {
    const html = await fs.readFile(path.join(outDir, 'index.html'), 'utf8');
    const gfMatches = html.matchAll(/fonts\.googleapis\.com\/css2?\?family=([^"'&]+)/gi);
    for (const m of gfMatches) {
      fonts.add(decodeURIComponent(m[1]).replace(/\+/g, ' ').split(':')[0]);
    }
    const hexMatches = html.matchAll(/#([0-9a-fA-F]{6})\b/g);
    for (const m of hexMatches) {
      if (colors.size < 12) colors.add(`#${m[1].toLowerCase()}`);
    }
  } catch {}

  for (const item of (breakdown?.other || [])) {
    if (/\.(woff2?|ttf|otf|eot)$/i.test(item.path)) {
      fonts.add(path.basename(item.path));
    }
  }

  const lines = [
    `Website Grabber - Developer README`,
    `==================================`,
    `Source URL   : ${report.startUrl}`,
    `Export Type  : ${format.toUpperCase()}`,
    `Total Size   : ${report.bytesHuman}`,
    `Time Taken   : ${report.seconds}s`,
    ``,
    `Asset Summary:`,
    `--------------`,
    `- Pages (HTML) : ${breakdown?.pages?.length ?? report.pagesSaved}`,
    `- Images       : ${breakdown?.images?.length ?? 0}`,
    `- Stylesheets  : ${breakdown?.css?.length ?? 0}`,
    `- Scripts (JS) : ${breakdown?.js?.length ?? 0}`,
    `- Fonts/Other  : ${breakdown?.other?.length ?? 0}`,
    ``,
    `Detected Fonts:`,
    `---------------`,
    fonts.size ? [...fonts].map((f) => `- ${f}`).join('\n') : `- (None detected in index.html)`,
    ``,
    `Detected Colors (Hex):`,
    `----------------------`,
    colors.size ? [...colors].join(', ') : `(None detected in index.html)`,
    ``,
    `How to Run / Open:`,
    `------------------`,
  ];

  if (format === 'react') {
    lines.push(
      `1. Open a terminal in this folder.`,
      `2. Run: npm install`,
      `3. Run: npm run dev`,
      `4. Open the local URL shown in terminal.`
    );
  } else if (format === 'wordpress') {
    lines.push(
      `1. Zip this folder.`,
      `2. In WordPress Admin -> Appearance -> Themes -> Add New -> Upload Theme.`,
      `3. Upload the ZIP and click Activate.`
    );
  } else {
    lines.push(
      `Option A (Recommended - works for all sites including Next.js / SPA):`,
      `  1. Open a terminal in this folder.`,
      `  2. Run: npx serve .`,
      `  3. Open http://localhost:3000 in your browser.`,
      ``,
      `Option B (Simple static HTML sites):`,
      `  Open index.html directly in your browser.`
    );
  }

  await fs.writeFile(path.join(outDir, 'README.txt'), lines.join('\n') + '\n', 'utf8');
}

if (!process.env.VERCEL && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Website Grabber UI running at http://localhost:${PORT}`);
  });
}
