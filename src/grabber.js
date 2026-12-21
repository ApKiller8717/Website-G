import fs from 'node:fs/promises';
import path from 'node:path';
import { localPathFor, relativeLink, normalizeStartUrl } from './paths.js';
import { fetchResource, formatBytes } from './fetcher.js';
import { transformHtml, transformCss, decodeText } from './parse.js';
import { createLogger } from './logger.js';

export const DEFAULTS = {
  out: './grabbed_sites',
  maxPages: 100,
  maxDepth: Infinity,
  concurrency: 4,
  timeout: 15000,
  retries: 2,
  delay: 0,
  maxSizeMB: 50,
  external: true, // also download assets hosted on other origins (CDNs)
  userAgent: 'WebsiteGrabber/1.0',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Grabber {
  constructor(options) {
    this.opts = { ...DEFAULTS, ...options };
    this.start = normalizeStartUrl(this.opts.url);
    this.origin = this.start.origin;
    this.outDir = path.resolve(this.opts.out);
    this.log = this.opts.logger ?? createLogger({ quiet: true });

    this.queue = [];
    this.seen = new Set(); // local paths already queued (dedupes URLs differing only by query/hash)
    this.saved = new Map(); // local path -> { type: 'page'|'css'|'asset', url, baseUrl, file }
    this.skipped = [];
    this.failed = [];
    this.pagesReserved = 0;
    this.active = 0;
    this.bytes = 0;
    this.stopping = false;
  }

  /* ---------------------------------------------------------------- */
  /* Public                                                            */
  /* ---------------------------------------------------------------- */

  async run() {
    const t0 = Date.now();
    const { maxPages, concurrency } = this.opts;
    this.log.info(`Website Grabber → ${this.start.href}`);
    this.log.info(`  output: ${path.join(this.outDir, this.start.hostname)}   max pages: ${maxPages}   concurrency: ${concurrency}`);

    const root = new URL(this.start.href);
    this.seen.add(localPathFor(root));
    this.queue.push({ url: root, kind: 'page', depth: 0, root: true });

    const onSigint = () => {
      if (this.stopping) process.exit(130);
      this.stopping = true;
      this.log.warn('Interrupted — finishing in-flight requests, then rewriting links (Ctrl+C again to force quit)');
    };
    process.on('SIGINT', onSigint);
    try {
      await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => this.worker()));
    } finally {
      process.off('SIGINT', onSigint);
    }

    for (const item of this.queue) this.skip(item.url, 'interrupted');
    this.queue.length = 0;

    this.log.info('Rewriting links for offline use…');
    await this.rewriteAll();

    return this.report(Date.now() - t0);
  }

  /* ---------------------------------------------------------------- */
  /* Queue / workers                                                   */
  /* ---------------------------------------------------------------- */

  async worker() {
    for (;;) {
      if (this.stopping) return;
      const item = this.queue.shift();
      if (!item) {
        if (this.active === 0) return;
        await sleep(20);
        continue;
      }
      this.active += 1;
      try {
        await this.process(item);
      } catch (err) {
        // Last-resort guard: a bug while handling one URL must not kill the crawl.
        this.fail(item.url, `unexpected error: ${err?.message ?? err}`);
      } finally {
        this.active -= 1;
      }
    }
  }

  enqueue(url, kind, depth) {
    const u = new URL(url.href);
    u.hash = '';
    if (kind === 'page' && u.origin !== this.origin) return; // never leave the origin for pages
    if (kind !== 'page' && !this.opts.external && u.origin !== this.origin) {
      this.skip(u, 'external asset (--no-external)');
      return;
    }
    const key = localPathFor(u);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (kind === 'page' && depth > this.opts.maxDepth) {
      this.skip(u, `beyond max depth (${this.opts.maxDepth})`);
      return;
    }
    this.queue.push({ url: u, kind, depth });
  }

  skip(url, reason) {
    this.skipped.push({ url: url.href ?? String(url), reason });
    this.log.debug(`skip ${url.href ?? url} — ${reason}`);
  }

  fail(url, reason) {
    this.failed.push({ url: url.href ?? String(url), reason });
    this.log.warn(`${reason}  ${this.display(url)}`);
  }

  display(url) {
    return url.origin === this.origin ? url.pathname + url.search : url.href;
  }

  /* ---------------------------------------------------------------- */
  /* Per-URL processing                                                */
  /* ---------------------------------------------------------------- */

  async process(item) {
    const { url, kind, depth } = item;
    const isPageKind = kind === 'page';

    if (isPageKind) {
      if (this.pagesReserved >= this.opts.maxPages) {
        this.skip(url, `max-pages limit (${this.opts.maxPages}) reached`);
        return;
      }
      this.pagesReserved += 1; // reserve a slot; released if this turns out not to be a saved page
    }
    const release = () => {
      if (isPageKind) this.pagesReserved -= 1;
    };

    if (this.opts.delay) await sleep(this.opts.delay);

    let res;
    try {
      res = await fetchResource(url.href, {
        timeout: this.opts.timeout,
        retries: this.opts.retries,
        userAgent: this.opts.userAgent,
        maxBytes: this.opts.maxSizeMB * 1024 * 1024,
        accept: isPageKind ? 'text/html,application/xhtml+xml,*/*;q=0.8' : '*/*',
        headers: this.opts.headers,
      });
    } catch (err) {
      release();
      if (err.code === 'TOO_LARGE') this.skip(url, err.message);
      this.fail(url, err.message);
      return;
    }

    const final = new URL(res.finalUrl);

    // Where this response will live locally.
    let localUrl = url;
    if (isPageKind && final.origin !== this.origin) {
      if (item.root) {
        // e.g. example.com → www.example.com: adopt the new origin for the whole crawl.
        this.log.info(`Start URL redirected to ${final.origin} — crawling that origin instead`);
        this.origin = final.origin;
        localUrl = new URL(url.pathname + url.search, final.origin);
        this.seen.add(localPathFor(localUrl));
      } else {
        release();
        this.skip(url, `redirected off-site to ${final.origin}`);
        return;
      }
    }
    const key = localPathFor(localUrl);

    const ct = res.contentType;
    const pathLooksCss = /\.css$/i.test(localUrl.pathname);
    const isHtml = /html/.test(ct) || (!ct && /\.x?html?$/i.test(localUrl.pathname));
    let type;
    if (kind === 'css') {
      if (/html/.test(ct)) {
        release();
        this.fail(url, 'expected CSS but got HTML');
        return;
      }
      type = 'css';
    } else if (isPageKind && isHtml) {
      type = 'page';
    } else if (/css/.test(ct) || pathLooksCss) {
      type = 'css';
    } else {
      type = 'asset';
    }

    if (isPageKind && type !== 'page') release(); // a link to a PDF/zip/etc. is an asset, not a page

    let data = res.body;
    let baseUrl = final;

    if (type === 'page') {
      const text = decodeText(res.body, res.rawContentType, { html: true });
      const { baseUrl: b } = transformHtml(text, final, ({ url: ref, kind: k }) => {
        if (k === 'link') this.enqueue(ref, 'page', depth + 1);
        else this.enqueue(ref, k, depth);
      });
      baseUrl = b;
      data = text;
    } else if (type === 'css') {
      const text = decodeText(res.body, res.rawContentType);
      transformCss(text, final, ({ url: ref, kind: k }) => {
        this.enqueue(ref, k, depth);
      });
      data = text;
    }

    let file;
    try {
      file = await this.writeOut(key, data);
    } catch (err) {
      release();
      this.fail(url, `cannot write ${key}: ${err.message}`);
      return;
    }

    this.saved.set(key, { type, url: final.href, baseUrl: baseUrl.href, file });
    this.bytes += res.body.length;

    const n = this.countOf(type);
    const label = type === 'page' ? `page ${n}/${this.opts.maxPages}` : type;
    this.log.ok(`${label.padEnd(10)} ${res.status} ${this.display(url)}  →  ${key}`);
  }

  countOf(type) {
    const wantPage = type === 'page';
    let n = 0;
    for (const e of this.saved.values()) if ((e.type === 'page') === wantPage) n += 1;
    return n;
  }

  async writeOut(key, data) {
    const file = path.join(this.outDir, ...key.split('/'));
    if (!file.startsWith(this.outDir + path.sep)) throw new Error('path escapes output directory');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
    return file;
  }

  /* ---------------------------------------------------------------- */
  /* Phase 2: offline link rewriting                                   */
  /* ---------------------------------------------------------------- */

  rewriteRef(url, kind, fromKey) {
    const target = new URL(url.href);
    const hash = target.hash;
    target.hash = '';
    const toKey = localPathFor(target);

    if (this.saved.has(toKey)) return relativeLink(fromKey, toKey) + hash;

    // Not mirrored (over the page limit, failed, external link…)
    if (kind === 'link' && url.origin !== this.origin) return undefined; // leave external links alone
    return url.href; // absolute URL so it still works online
  }

  async rewriteAll() {
    for (const [key, entry] of this.saved) {
      if (entry.type === 'asset') continue;
      try {
        const original = await fs.readFile(entry.file, 'utf8');
        const handler = ({ url, kind }) => this.rewriteRef(url, kind, key);
        const base = new URL(entry.baseUrl);
        const out =
          entry.type === 'page'
            ? transformHtml(original, base, handler, { rewrite: true }).html
            : transformCss(original, base, handler);
        await fs.writeFile(entry.file, out);
      } catch (err) {
        this.log.warn(`could not rewrite links in ${key}: ${err.message}`);
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Report                                                            */
  /* ---------------------------------------------------------------- */

  report(elapsedMs) {
    let pagesSaved = 0;
    let assetsSaved = 0;
    for (const e of this.saved.values()) {
      if (e.type === 'page') pagesSaved += 1;
      else assetsSaved += 1;
    }
    const skippedByReason = {};
    for (const s of this.skipped) {
      const reason = s.reason.replace(/redirected off-site to .*/, 'redirected off-site');
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
    }
    return {
      startUrl: this.start.href,
      origin: this.origin,
      outDir: path.join(this.outDir, new URL(this.origin).hostname),
      pagesSaved,
      assetsSaved,
      skipped: this.skipped.length,
      skippedByReason,
      failed: this.failed,
      bytes: this.bytes,
      bytesHuman: formatBytes(this.bytes),
      seconds: +(elapsedMs / 1000).toFixed(1),
    };
  }
}
