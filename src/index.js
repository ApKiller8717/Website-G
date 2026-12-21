import { Grabber } from './grabber.js';

export { Grabber, DEFAULTS } from './grabber.js';
export { localPathFor, relativeLink, normalizeStartUrl } from './paths.js';

/** Programmatic entry point: `await grab({ url, out, maxPages, ... })` → summary report. */
export async function grab(options) {
  return new Grabber(options).run();
}
