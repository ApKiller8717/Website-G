import * as cheerio from 'cheerio';

const SKIP_SCHEME = /^(?:data|javascript|mailto|tel|blob|about|sms|file):/i;
const ICON_RELS = new Set(['icon', 'shortcut', 'apple-touch-icon', 'apple-touch-icon-precomposed', 'mask-icon']);

/** Resolve a raw attribute/url() value; returns a URL or null if it isn't a fetchable http(s) reference. */
export function resolveRef(raw, base) {
  if (!raw) return null;
  const t = raw.trim();
  if (!t || t.startsWith('#') || SKIP_SCHEME.test(t)) return null;
  try {
    const u = new URL(t, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Text decoding                                                       */
/* ------------------------------------------------------------------ */

function safeDecoder(label) {
  try {
    return new TextDecoder(label || 'utf-8');
  } catch {
    return new TextDecoder('utf-8');
  }
}

export function decodeText(buf, rawContentType = '', { html = false } = {}) {
  let label = /charset=["']?([\w-]+)/i.exec(rawContentType)?.[1];
  if (!label && html) {
    const head = buf.subarray(0, 2048).toString('latin1');
    label = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
  }
  return safeDecoder(label).decode(buf);
}

/* ------------------------------------------------------------------ */
/* CSS                                                                 */
/* ------------------------------------------------------------------ */

// group 1-3: @import target (double-quoted / single-quoted / bare), group 4-6: url(...) target
const CSS_REF_RE =
  /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^)'"\s;]+))\s*\)?|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)/gi;

/**
 * Visit every url(...) and @import in a CSS string.
 * handler({url, kind}) may return a replacement string (written as a quoted url).
 * kind is 'css' for @import, 'asset' for everything else.
 */
export function transformCss(css, baseUrl, handler) {
  return css.replace(CSS_REF_RE, (match, i1, i2, i3, u1, u2, u3) => {
    const isImport = /^@import/i.test(match);
    const raw = isImport ? (i1 ?? i2 ?? i3) : (u1 ?? u2 ?? u3);
    const url = resolveRef(raw, baseUrl);
    if (!url) return match;
    const out = handler({ url, kind: isImport ? 'css' : 'asset' });
    if (typeof out !== 'string') return match;
    const quoted = `"${out.replace(/"/g, '%22')}"`;
    return isImport ? `@import url(${quoted})` : `url(${quoted})`;
  });
}

/* ------------------------------------------------------------------ */
/* HTML                                                                */
/* ------------------------------------------------------------------ */

function parseSrcset(s) {
  const out = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(s[i])) i++;
    if (i >= n) break;
    let start = i;
    while (i < n && !/\s/.test(s[i])) i++;
    let url = s.slice(start, i);
    let desc = '';
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      start = i;
      while (i < n && s[i] !== ',') i++;
      desc = s.slice(start, i).replace(/\s+/g, ' ').trimEnd();
    }
    if (url) out.push({ url, desc });
  }
  return out;
}

/**
 * Walk an HTML document and visit every reference we care about.
 *
 *   handler({url, kind}) -> string | undefined
 *     kind: 'link'  <a href>/<area href>   (page candidates)
 *           'css'   <link rel=stylesheet>, CSS @import
 *           'asset' scripts, images, icons, media, url(...) in CSS
 *     Returning a string replaces the attribute value (only used when rewriting).
 *
 * Returns { html, baseUrl }.
 * With { rewrite: true } the output is also made safe for file:// browsing
 * (<base> removed, integrity/crossorigin stripped from rewritten tags, UTF-8 charset meta).
 */
export function transformHtml(html, pageUrl, handler, { rewrite = false } = {}) {
  const $ = cheerio.load(html);

  let base = pageUrl;
  const baseHref = $('base[href]').first().attr('href');
  if (baseHref) {
    const b = resolveRef(baseHref, pageUrl);
    if (b) base = b;
  }

  // Returns true when the attribute was rewritten.
  const apply = (el, attr, kind) => {
    const url = resolveRef($(el).attr(attr), base);
    if (!url) return false;
    const out = handler({ url, kind });
    if (typeof out !== 'string') return false;
    $(el).attr(attr, out);
    return true;
  };

  const applySrcset = (el, attr) => {
    const raw = $(el).attr(attr);
    if (!raw) return;
    let changed = false;
    const parts = parseSrcset(raw).map(({ url, desc }) => {
      const u = resolveRef(url, base);
      const out = u && handler({ url: u, kind: 'asset' });
      if (typeof out === 'string') {
        changed = true;
        return out + desc;
      }
      return url + desc;
    });
    if (changed) $(el).attr(attr, parts.join(', '));
  };

  const strip = (el) => $(el).removeAttr('integrity').removeAttr('crossorigin');

  $('a[href], area[href]').each((_, el) => {
    apply(el, 'href', 'link');
  });

  $('link[href]').each((_, el) => {
    const rels = ($(el).attr('rel') ?? '').toLowerCase().split(/\s+/);
    let kind = null;
    if (rels.includes('stylesheet')) kind = 'css';
    else if (rels.some((r) => ICON_RELS.has(r))) kind = 'asset';
    if (kind && apply(el, 'href', kind) && rewrite) strip(el);
  });

  $('script[src]').each((_, el) => {
    if (apply(el, 'src', 'asset') && rewrite) strip(el);
  });

  $('img[src], img[data-src], source[src], video[src], audio[src], input[type="image"][src]').each((_, el) => {
    apply(el, 'src', 'asset');
    apply(el, 'data-src', 'asset');
  });
  $('video[poster]').each((_, el) => {
    apply(el, 'poster', 'asset');
  });
  $('img[srcset], source[srcset], img[data-srcset]').each((_, el) => {
    applySrcset(el, 'srcset');
    applySrcset(el, 'data-srcset');
  });

  // Inline CSS: style="" attributes and <style> blocks
  $('[style]').each((_, el) => {
    const css = $(el).attr('style');
    const out = transformCss(css, base, handler);
    if (out !== css) $(el).attr('style', out);
  });
  $('style').each((_, el) => {
    const css = $(el).text();
    const out = transformCss(css, base, handler);
    if (out !== css) $(el).text(out);
  });

  if (rewrite) {
    $('base').remove();
    $('meta[charset], meta[http-equiv="Content-Type" i]').remove();
    $('head').prepend('<meta charset="utf-8">');
  }

  return { html: $.html(), baseUrl: base };
}
