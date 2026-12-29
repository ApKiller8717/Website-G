# Website Grabber

Mirror a website to local disk, **preserving its URL path structure**, and rewrite links so the copy opens offline.

## Setup

Requires Node.js 18.17+ (uses built-in `fetch`). One dependency: [`cheerio`](https://cheerio.js.org/) for HTML parsing.

```bash
cd website-grabber
npm install
```

## Run

```bash
# basic
node bin/website-grabber.js https://example.com

# with options
node bin/website-grabber.js https://example.com --max-pages 50 --out ./grabbed_sites

# via npm
npm start -- https://example.com -m 50 -o ./grabbed_sites

# optional: install the `website-grabber` command globally from this folder
npm link
website-grabber https://example.com --max-pages 50
```

Then open `grabbed_sites/example.com/index.html` in your browser.

### Options

| Flag                            | Default              | Description                                     |
| ------------------------------- | -------------------- | ----------------------------------------------- |
| `-m, --max-pages <n>`           | 100                  | Max HTML pages to save                          |
| `-o, --out <dir>`               | `./grabbed_sites`    | Output directory                                |
| `-c, --concurrency <n>`         | 4                    | Parallel downloads                              |
| `-d, --max-depth <n>`           | unlimited            | Max link depth from the start page              |
| `--timeout <ms>`                | 15000                | Per-request timeout                             |
| `--retries <n>`                 | 2                    | Retries for timeouts, network errors, 5xx/429   |
| `--delay <ms>`                  | 0                    | Wait before each request (be polite)            |
| `--max-size <MB>`               | 50                   | Skip files larger than this                     |
| `--no-external`                 | off                  | Don't download assets from other origins (CDNs) |
| `--user-agent <str>`            | `WebsiteGrabber/1.0` | User-Agent header                               |
| `-v, --verbose` / `-q, --quiet` |                      | More / less logging                             |

Exit codes: `0` at least one page saved · `1` nothing saved / fatal · `2` bad usage.

## Folder structure

```
website-grabber/
├── package.json
├── README.md
├── .gitignore
├── bin/
│   └── website-grabber.js     # CLI entry point (shebang)
├── src/
│   ├── cli.js                 # argument parsing, summary output
│   ├── grabber.js             # crawler: queue, workers, saving, link rewriting
│   ├── parse.js               # HTML (cheerio) + CSS reference extraction/rewriting
│   ├── paths.js               # URL → local path mapping, relative links
│   ├── fetcher.js             # fetch with timeout, retries, size limit
│   ├── logger.js
│   └── index.js               # programmatic API: grab({ url, out, ... })
└── test/
    └── grabber.test.js        # end-to-end tests against a local test server
```

Run the tests with `npm test`.

## How it maps URLs to files

Output goes to `<out>/<hostname>/<pathname>`; query strings and hashes never appear in filenames.

| URL                                | Saved as                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `https://a.com/`                   | `a.com/index.html`                                                                             |
| `https://a.com/blog/`              | `a.com/blog/index.html`                                                                        |
| `https://a.com/about`              | `a.com/about/index.html` (no extension → directory, so `/about` and `/about/team` can coexist) |
| `https://a.com/css/site.css?v=9#x` | `a.com/css/site.css`                                                                           |
| `https://a.com/shop.php?id=2`      | `a.com/shop.php.html` (so browsers render it)                                                  |
| `https://cdn.other.com/lib.js`     | `cdn.other.com/lib.js`                                                                         |

Because the query is ignored, URLs that differ only by query string (`/page?id=1` vs `/page?id=2`) map to **one** file - the first one fetched wins.

## How it works

1. **Crawl** (BFS, N parallel workers): fetch a URL → extract `<a href>` (same-origin only, queued as pages) and assets (`<link rel=stylesheet|icon>`, `<script src>`, `<img src/srcset>`, `<source>`, `<video poster>`, inline `style=""`, `<style>` blocks, and CSS `url(...)` / `@import`, recursively). Each mapped local path is queued at most once, which prevents loops.
2. **Rewrite** (after the crawl): every saved HTML/CSS file is re-read and each reference is rewritten to a relative path **only if its target was actually saved**. Anything not mirrored (over the page limit, failed, 404) becomes an absolute URL, so it still works online instead of being a dead local link. External `<a>` links are left alone.
3. For `file://` use, the rewrite also removes `<base>`, `integrity`/`crossorigin` attributes on rewritten tags, and normalises the charset to UTF-8.

Resilience: HTTP errors, timeouts, DNS/connection failures, oversize files and unwritable paths are logged and counted - never fatal. Ctrl+C stops cleanly, still rewrites links, and prints the summary.

## Limitations

- Static HTML only: pages built by JavaScript at runtime (SPAs) aren't rendered.
- Doesn't read `robots.txt` - use `--delay`/`--concurrency` and only mirror sites you're allowed to copy.
- No cookies/login. `<iframe>`, `<meta refresh>`, `@font-face` `local()`, and URLs built in JS aren't followed.
