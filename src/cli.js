import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { Grabber, DEFAULTS } from './grabber.js';
import { createLogger, c } from './logger.js';

const HELP = `
${c.bold('Website Grabber')} — mirror a website to disk, keeping its URL path structure.

${c.bold('Usage')}
  website-grabber <url> [options]
  npm start -- <url> [options]

${c.bold('Options')}
  -m, --max-pages <n>      Maximum HTML pages to save            (default ${DEFAULTS.maxPages})
  -o, --out <dir>          Output directory                      (default ${DEFAULTS.out})
  -c, --concurrency <n>    Parallel downloads                    (default ${DEFAULTS.concurrency})
  -d, --max-depth <n>      Max link depth from the start page    (default unlimited)
      --timeout <ms>       Per-request timeout                   (default ${DEFAULTS.timeout})
      --retries <n>        Retries for timeouts / 5xx / network  (default ${DEFAULTS.retries})
      --delay <ms>         Wait before each request              (default ${DEFAULTS.delay})
      --max-size <MB>      Skip files larger than this           (default ${DEFAULTS.maxSizeMB})
      --no-external        Don't download assets hosted on other origins (CDNs)
      --user-agent <str>   User-Agent header                     (default ${DEFAULTS.userAgent})
  -v, --verbose            Also log skipped URLs
  -q, --quiet              Only print errors and the final summary
  -h, --help               Show this help
      --version            Show version

${c.bold('Examples')}
  website-grabber https://example.com
  website-grabber https://example.com --max-pages 50 --out ./grabbed_sites
  website-grabber example.com -m 20 -c 8 --no-external
`;

function toNumber(name, value, { min = 0, integer = true } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    throw new UsageError(`--${name} must be ${integer ? 'an integer' : 'a number'} ≥ ${min} (got "${value}")`);
  }
  return n;
}

class UsageError extends Error {}

export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'max-pages': { type: 'string', short: 'm' },
        out: { type: 'string', short: 'o' },
        concurrency: { type: 'string', short: 'c' },
        'max-depth': { type: 'string', short: 'd' },
        timeout: { type: 'string' },
        retries: { type: 'string' },
        delay: { type: 'string' },
        'max-size': { type: 'string' },
        'no-external': { type: 'boolean' },
        'user-agent': { type: 'string' },
        verbose: { type: 'boolean', short: 'v' },
        quiet: { type: 'boolean', short: 'q' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    });
  } catch (err) {
    console.error(`${c.red('Error:')} ${err.message}\n${HELP}`);
    return 2;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(pkg.version);
    return 0;
  }
  if (positionals.length !== 1) {
    console.error(`${c.red('Error:')} expected exactly one starting URL.\n${HELP}`);
    return 2;
  }

  let grabber;
  try {
    const options = {
      url: positionals[0],
      logger: createLogger({ quiet: values.quiet, verbose: values.verbose }),
    };
    if (values.out) options.out = values.out;
    if (values['max-pages']) options.maxPages = toNumber('max-pages', values['max-pages'], { min: 1 });
    if (values.concurrency) options.concurrency = toNumber('concurrency', values.concurrency, { min: 1 });
    if (values['max-depth']) options.maxDepth = toNumber('max-depth', values['max-depth'], { min: 0 });
    if (values.timeout) options.timeout = toNumber('timeout', values.timeout, { min: 1 });
    if (values.retries) options.retries = toNumber('retries', values.retries, { min: 0 });
    if (values.delay) options.delay = toNumber('delay', values.delay, { min: 0 });
    if (values['max-size']) options.maxSizeMB = toNumber('max-size', values['max-size'], { min: 0.001, integer: false });
    if (values['no-external']) options.external = false;
    if (values['user-agent']) options.userAgent = values['user-agent'];
    grabber = new Grabber(options);
  } catch (err) {
    console.error(`${c.red('Error:')} ${err.message}`);
    return 2;
  }

  let report;
  try {
    report = await grabber.run();
  } catch (err) {
    console.error(`${c.red('Fatal:')} ${err?.stack ?? err}`);
    return 1;
  }

  printSummary(report);
  return report.pagesSaved > 0 ? 0 : 1;
}

function printSummary(r) {
  const line = '─'.repeat(52);
  console.log(`\n${line}\n${c.bold('Summary')}`);
  console.log(`  Pages saved   : ${c.green(r.pagesSaved)}`);
  console.log(`  Assets saved  : ${c.green(r.assetsSaved)}`);
  console.log(`  Skipped       : ${r.skipped}`);
  for (const [reason, n] of Object.entries(r.skippedByReason)) console.log(c.dim(`      ${n} × ${reason}`));
  console.log(`  Failed        : ${r.failed.length ? c.red(r.failed.length) : 0}`);
  for (const f of r.failed.slice(0, 15)) console.log(c.dim(`      ${f.reason} — ${f.url}`));
  if (r.failed.length > 15) console.log(c.dim(`      … and ${r.failed.length - 15} more`));
  console.log(`  Downloaded    : ${r.bytesHuman} in ${r.seconds}s`);
  console.log(`  Saved to      : ${r.outDir}`);
  if (r.pagesSaved === 0) console.log(c.red('\nNo pages were saved — check the URL and your network connection.'));
  else console.log(`\nOpen ${c.cyan(`${r.outDir}/index.html`)} in a browser to browse offline.`);
  console.log(line);
}
