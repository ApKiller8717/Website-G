import path from 'node:path';
import crypto from 'node:crypto';

const MAX_SEGMENT = 120;

// Server-side page extensions: the browser can't render these from disk,
// so they get ".html" appended (e.g. /shop.php -> shop.php.html).
const SERVER_PAGE_EXTS = new Set([
  'php', 'asp', 'aspx', 'jsp', 'jspx', 'cgi', 'cfm', 'shtml', 'pl',
]);

// A "real" extension: 1-8 alphanumerics with at least one letter,
// so "release-1.2" is treated as a directory name, not a ".2" file.
const EXT_RE = /\.(?=[a-z0-9]*[a-z])([a-z0-9]{1,8})$/i;

function safeSegment(raw) {
  let s;
  try {
    s = decodeURIComponent(raw);
  } catch {
    s = raw;
  }
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\x00-\x1f<>:"|?*\\/]/g, '_').replace(/[. ]+$/, '');
  if (!s || s === '.' || s === '..') s = '_';
  if (s.length > MAX_SEGMENT) {
    const ext = path.extname(s).slice(0, 12);
    const hash = crypto.createHash('sha1').update(s).digest('hex').slice(0, 8);
    s = `${s.slice(0, MAX_SEGMENT - ext.length - 9)}-${hash}${ext}`;
  }
  return s;
}

/**
 * Map a URL to a posix-style path relative to the output root:
 *   <hostname>/<pathname segments...>
 *
 *   https://a.com/            -> a.com/index.html
 *   https://a.com/blog/       -> a.com/blog/index.html
 *   https://a.com/about       -> a.com/about/index.html   (no extension => directory)
 *   https://a.com/css/x.css?v=2#h -> a.com/css/x.css      (query/hash ignored)
 *
 * The result depends only on the URL, so it can be computed before a
 * resource is downloaded (needed for link rewriting).
 */
export function localPathFor(input) {
  const u = input instanceof URL ? input : new URL(input);
  const host = u.hostname.replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown-host';

  const rawSegs = u.pathname.split('/').filter(Boolean);
  const segs = rawSegs.map(safeSegment);
  const trailingSlash = u.pathname.endsWith('/') || segs.length === 0;

  if (trailingSlash) {
    segs.push('index.html');
  } else {
    const last = segs[segs.length - 1];
    const m = EXT_RE.exec(last);
    if (!m) {
      segs.push('index.html');
    } else if (SERVER_PAGE_EXTS.has(m[1].toLowerCase())) {
      segs[segs.length - 1] = `${last}.html`;
    }
  }
  return [host, ...segs].join('/');
}

/** Relative, URL-encoded link from one local file to another (both posix paths). */
export function relativeLink(fromLocal, toLocal) {
  const rel = path.posix.relative(path.posix.dirname(fromLocal), toLocal);
  return rel.split('/').map(encodeURIComponent).join('/');
}

/** Accept "example.com" as shorthand for "https://example.com". */
export function normalizeStartUrl(input) {
  const raw = String(input).trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error(`Invalid URL: ${input}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Only http(s) URLs are supported (got ${u.protocol})`);
  }
  u.hash = '';
  return u;
}
