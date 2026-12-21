import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { grab, localPathFor } from '../src/index.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

let site; // main site, reached as http://127.0.0.1:PORT
let cdn; // "CDN", reached as http://localhost:PORT (different hostname => different origin)
let out;
let hits = {};

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, () => resolve(server));
  });
}

before(async () => {
  out = await fs.mkdtemp(path.join(os.tmpdir(), 'grabber-test-'));
  cdn = await listen((req, res) => {
    if (req.url === '/lib.js') {
      res.setHeader('content-type', 'text/javascript');
      return res.end('window.cdn = true;');
    }
    res.statusCode = 404;
    res.end('nope');
  });
  const cdnPort = cdn.address().port;

  const html = (body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>t</title>${head}</head><body>${body}</body></html>`;

  const routes = {
    '/': () => [
      'text/html',
      html(
        `<a href="/about">About</a> <a href="/blog/">Blog</a> <a href="/blog/post-1?x=1#sec">Post</a>
         <a href="/missing">Missing</a> <a href="/slow">Slow</a> <a href="/redirect">Redirect</a>
         <a href="/files/doc.pdf">PDF</a> <a href="https://example.org/ext">External</a> <a href="mailto:a@b.c">Mail</a>
         <a href="/loop">Loop</a> <a href="/legacy.php?id=3">Legacy</a>
         <img src="/img/logo.png" srcset="/img/logo.png 1x, /img/logo@2x.png 2x">
         <img src="/img/broken.png">
         <div style="background:url('/img/inline.png')"></div>
         <script src="/js/app.js" integrity="sha384-abc" crossorigin="anonymous"></script>
         <script src="http://localhost:${cdnPort}/lib.js"></script>`,
        `<link rel="stylesheet" href="/css/main.css"><link rel="icon" href="/favicon.png">
         <style>.x{background:url(/img/style-tag.png)}</style>`,
      ),
    ],
    '/about': () => ['text/html', html('<a href="/">Home</a> <a href="/about/team/">Team</a> <a href="../blog/">Blog</a> <img src="../img/logo.png">', '<link rel="stylesheet" href="../css/main.css">')],
    '/about/team/': () => ['text/html', html('<a href="/about">Up</a> <a href="/#top">Top</a>')],
    '/blog/': () => ['text/html', html('<a href="post-1">P1</a> <a href="post-2">P2</a>')],
    '/blog/post-1': () => ['text/html', html('<a href="/blog/">Index</a> post one')],
    '/blog/post-2': () => ['text/html', html('<a href="/blog/">Index</a> <a href="/blog/post-2">self</a> post two')],
    '/loop': () => ['text/html', html('<a href="/loop">self</a> <a href="/loop?again=1">self2</a> <a href="/">home</a>')],
    '/legacy.php': () => ['text/html', html('<a href="/">Home</a> legacy')],
    '/css/main.css': () => [
      'text/css',
      `@import "base.css";\n@import url('./theme.css') screen;\nbody{background:url(../img/bg.png)}\n@font-face{src:url("/fonts/f.woff2") format("woff2"), url(data:font/woff;base64,AAAA)}\n.gone{background:url(/img/nothere.png)}`,
    ],
    '/css/base.css': () => ['text/css', `h1{color:red;background:url(sprite.png)}`],
    '/css/theme.css': () => ['text/css', `@import "main.css";\np{color:blue}`], // import cycle
    '/css/sprite.png': () => ['image/png', PNG],
    '/img/logo.png': () => ['image/png', PNG],
    '/img/logo@2x.png': () => ['image/png', PNG],
    '/img/bg.png': () => ['image/png', PNG],
    '/img/inline.png': () => ['image/png', PNG],
    '/img/style-tag.png': () => ['image/png', PNG],
    '/favicon.png': () => ['image/png', PNG],
    '/fonts/f.woff2': () => ['font/woff2', Buffer.from('wOF2')],
    '/js/app.js': () => ['text/javascript', 'console.log("hi")'],
    '/files/doc.pdf': () => ['application/pdf', Buffer.from('%PDF-1.4 fake')],
  };

  site = await listen((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits[u.pathname] = (hits[u.pathname] ?? 0) + 1;
    if (u.pathname === '/redirect') {
      res.statusCode = 302;
      res.setHeader('location', '/about');
      return res.end();
    }
    if (u.pathname === '/slow') {
      return setTimeout(() => {
        res.setHeader('content-type', 'text/html');
        res.end(html('slow'));
      }, 3000);
    }
    const route = routes[u.pathname];
    if (!route) {
      res.statusCode = 404;
      res.setHeader('content-type', 'text/html');
      return res.end('<h1>not found</h1>');
    }
    const [type, body] = route();
    res.setHeader('content-type', type);
    res.end(body);
  });
});

after(async () => {
  site.close();
  cdn.close();
  site.closeAllConnections?.();
  await fs.rm(out, { recursive: true, force: true });
});

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function walk(dir) {
  const files = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(p)));
    else files.push(p);
  }
  return files;
}

test('localPathFor maps URLs to mirrored paths', () => {
  const cases = {
    'https://a.com/': 'a.com/index.html',
    'https://a.com': 'a.com/index.html',
    'https://a.com/blog/': 'a.com/blog/index.html',
    'https://a.com/about': 'a.com/about/index.html',
    'https://a.com/about/us.html?x=1#h': 'a.com/about/us.html',
    'https://a.com/css/site.css?v=9': 'a.com/css/site.css',
    'https://a.com/shop.php?id=2': 'a.com/shop.php.html',
    'https://a.com/release-1.2': 'a.com/release-1.2/index.html',
    'https://a.com/a%20b/c%2Fd.png': 'a.com/a b/c_d.png',
    'https://a.com/..%2f..%2fetc/passwd': 'a.com/.._.._etc/passwd/index.html',
  };
  for (const [url, expected] of Object.entries(cases)) assert.equal(localPathFor(url), expected, url);
});

test('mirrors the site, survives errors, and produces an offline-browsable copy', async () => {
  const base = `http://127.0.0.1:${site.address().port}`;
  const report = await grab({ url: `${base}/`, out, maxPages: 50, timeout: 700, retries: 0, concurrency: 4 });
  const root = path.join(out, '127.0.0.1');
  const f = (p) => path.join(root, p);

  // --- structure mirrored
  for (const p of [
    'index.html',
    'about/index.html',
    'about/team/index.html',
    'blog/index.html',
    'blog/post-1/index.html',
    'blog/post-2/index.html',
    'loop/index.html',
    'legacy.php.html',
    'css/main.css',
    'css/base.css',
    'css/theme.css',
    'css/sprite.png',
    'img/logo.png',
    'img/logo@2x.png',
    'img/bg.png',
    'img/inline.png',
    'img/style-tag.png',
    'favicon.png',
    'fonts/f.woff2',
    'js/app.js',
    'files/doc.pdf',
  ]) {
    assert.ok(await exists(f(p)), `missing ${p}`);
  }
  assert.ok(await exists(path.join(out, 'localhost', 'lib.js')), 'cross-origin asset saved under its own host folder');

  // --- no infinite loops / duplicate fetches (query & hash variants collapse)
  assert.equal(hits['/loop'], 1);
  assert.equal(hits['/blog/post-1'], 1);
  assert.equal(hits['/about'], 1 + 1, '/about linked directly + via /redirect');

  // --- failures reported, not fatal
  const failedUrls = report.failed.map((x) => x.url);
  assert.ok(failedUrls.some((u) => u.endsWith('/missing')), '404 page reported');
  assert.ok(failedUrls.some((u) => u.endsWith('/slow')), 'timeout reported');
  assert.ok(failedUrls.some((u) => u.endsWith('/img/broken.png')), '404 asset reported');
  assert.ok(failedUrls.some((u) => u.endsWith('/img/nothere.png')), '404 asset inside CSS reported');
  assert.ok(report.failed.find((x) => x.url.endsWith('/slow')).reason.includes('timeout'));
  assert.ok(!(await exists(f('missing/index.html'))));
  assert.ok(!(await exists(path.join(out, 'example.org'))), 'external pages are not crawled');

  // --- rewriting
  const index = await fs.readFile(f('index.html'), 'utf8');
  assert.match(index, /href="css\/main\.css"/);
  assert.match(index, /href="about\/index\.html"/);
  assert.match(index, /href="blog\/post-1\/index\.html#sec"/);
  assert.match(index, /src="img\/logo\.png"/);
  assert.match(index, /img\/logo\.png 1x, img\/logo%402x\.png 2x/);
  assert.match(index, /url\((?:"|&quot;)img\/inline\.png(?:"|&quot;)\)/); // inside a style="" attribute
  assert.match(index, /url\("img\/style-tag\.png"\)/);
  assert.match(index, /src="\.\.\/localhost\/lib\.js"/);
  assert.match(index, /href="files\/doc\.pdf"/);
  assert.match(index, /href="legacy\.php\.html"/);
  assert.match(index, /href="https:\/\/example\.org\/ext"/, 'external links untouched');
  assert.match(index, /href="mailto:a@b\.c"/);
  assert.doesNotMatch(index, /integrity=|crossorigin=/);
  assert.match(index, /<meta charset="utf-8">/);
  // un-mirrored internal pages fall back to the absolute online URL
  assert.ok(index.includes(`href="${base}/missing"`));

  const about = await fs.readFile(f('about/index.html'), 'utf8');
  assert.match(about, /href="\.\.\/index\.html"/);
  assert.match(about, /href="team\/index\.html"/);
  assert.match(about, /href="\.\.\/blog\/index\.html"/);
  assert.match(about, /href="\.\.\/css\/main\.css"/);
  assert.match(about, /src="\.\.\/img\/logo\.png"/);

  const team = await fs.readFile(f('about/team/index.html'), 'utf8');
  assert.match(team, /href="\.\.\/\.\.\/index\.html#top"/);

  const css = await fs.readFile(f('css/main.css'), 'utf8');
  assert.match(css, /@import url\("base\.css"\)/);
  assert.match(css, /@import url\("theme\.css"\) screen/);
  assert.match(css, /url\("\.\.\/img\/bg\.png"\)/);
  assert.match(css, /url\("\.\.\/fonts\/f\.woff2"\)/);
  assert.match(css, /url\(data:font\/woff;base64,AAAA\)/, 'data: URIs untouched');
  assert.match(css, new RegExp(`url\\("${base}/img/nothere\\.png"\\)`), 'unsaved asset → absolute URL');
  assert.match(await fs.readFile(f('css/base.css'), 'utf8'), /url\("sprite\.png"\)/);

  // --- every relative reference in every saved HTML/CSS file resolves to a real file
  const broken = [];
  for (const file of await walk(out)) {
    const dir = path.dirname(file);
    const refs = [];
    if (file.endsWith('.html')) {
      const $ = cheerio.load(await fs.readFile(file, 'utf8'));
      $('[href],[src]').each((_, el) => refs.push($(el).attr('href') ?? $(el).attr('src')));
    } else if (file.endsWith('.css')) {
      const txt = await fs.readFile(file, 'utf8');
      for (const m of txt.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) refs.push(m[1]);
    } else continue;
    for (const ref of refs) {
      if (!ref || /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(ref)) continue; // absolute / fragment
      const target = path.join(dir, decodeURIComponent(ref.split('#')[0].split('?')[0]));
      if (!(await exists(target))) broken.push(`${path.relative(out, file)} → ${ref}`);
    }
  }
  assert.deepEqual(broken, [], 'all relative links must resolve offline');

  // --- summary numbers
  // /, about, team, blog, post-1, post-2, loop, legacy.php, + /redirect (saved at its requested path)
  assert.equal(report.pagesSaved, 9);
  assert.ok(report.assetsSaved >= 13);
  assert.ok(report.failed.length >= 4);
});

test('--max-pages caps saved pages and leaves the rest as absolute links', async () => {
  const out2 = await fs.mkdtemp(path.join(os.tmpdir(), 'grabber-test2-'));
  try {
    const base = `http://127.0.0.1:${site.address().port}`;
    const report = await grab({ url: `${base}/`, out: out2, maxPages: 2, timeout: 700, retries: 0, external: false });
    assert.equal(report.pagesSaved, 2);
    assert.ok(report.skipped > 0);
    assert.ok(Object.keys(report.skippedByReason).some((r) => r.includes('max-pages')));
    assert.ok(Object.keys(report.skippedByReason).some((r) => r.includes('external asset')));
    const index = await fs.readFile(path.join(out2, '127.0.0.1', 'index.html'), 'utf8');
    assert.ok(index.includes(`href="${base}/blog/"`) || index.includes('blog/index.html'));
    for (const m of index.matchAll(/href="([^"]+)"/g)) {
      if (/^(?:https?:|mailto:)/.test(m[1])) continue;
      assert.ok(await exists(path.join(out2, '127.0.0.1', decodeURIComponent(m[1].split('#')[0]))), `dangling: ${m[1]}`);
    }
  } finally {
    await fs.rm(out2, { recursive: true, force: true });
  }
});

test('unreachable host does not crash and reports a failure', async () => {
  const out3 = await fs.mkdtemp(path.join(os.tmpdir(), 'grabber-test3-'));
  try {
    const report = await grab({ url: 'http://127.0.0.1:1/', out: out3, timeout: 500, retries: 1 });
    assert.equal(report.pagesSaved, 0);
    assert.equal(report.failed.length, 1);
    assert.match(report.failed[0].reason, /network error|timeout/);
  } finally {
    await fs.rm(out3, { recursive: true, force: true });
  }
});
