const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  dim: paint(2),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
  bold: paint(1),
};

export function createLogger({ quiet = false, verbose = false } = {}) {
  return {
    info: (msg) => !quiet && console.log(msg),
    ok: (msg) => !quiet && console.log(`${c.green('✔')} ${msg}`),
    warn: (msg) => !quiet && console.warn(`${c.yellow('!')} ${msg}`),
    error: (msg) => console.error(`${c.red('✖')} ${msg}`),
    debug: (msg) => verbose && !quiet && console.log(c.dim(msg)),
  };
}
