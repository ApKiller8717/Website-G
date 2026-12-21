const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class FetchError extends Error {
  constructor(message, { status, retryable = false, code, retryAfterMs } = {}) {
    super(message);
    this.name = 'FetchError';
    this.status = status;
    this.retryable = retryable;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

const NON_RETRYABLE_CODES = new Set(['ENOTFOUND', 'ERR_INVALID_URL', 'ERR_INVALID_PROTOCOL']);

/**
 * Download one URL fully into memory.
 * Retries timeouts, network errors, 408/425/429 and 5xx with backoff.
 * Throws FetchError on failure; never leaves a request hanging.
 */
export async function fetchResource(url, opts = {}) {
  const { retries = 2 } = opts;
  let attempt = 0;
  for (;;) {
    try {
      return await attemptFetch(url, opts);
    } catch (err) {
      if (!(err instanceof FetchError) || !err.retryable || attempt >= retries) throw err;
      attempt += 1;
      await sleep(err.retryAfterMs ?? 400 * 2 ** (attempt - 1));
    }
  }
}

async function attemptFetch(url, { timeout = 15000, userAgent, maxBytes = 0, accept = '*/*', headers = {} }) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeout);

  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'user-agent': userAgent, accept, ...headers },
    });

    if (!res.ok) {
      const ra = Number(res.headers.get('retry-after'));
      await res.body?.cancel().catch(() => {});
      throw new FetchError(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`, {
        status: res.status,
        retryable: res.status >= 500 || [408, 425, 429].includes(res.status),
        retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 10) * 1000 : undefined,
      });
    }

    const declared = Number(res.headers.get('content-length'));
    if (maxBytes && declared > maxBytes) {
      ctrl.abort();
      throw new FetchError(`too large (${formatBytes(declared)} > ${formatBytes(maxBytes)})`, { code: 'TOO_LARGE' });
    }

    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (maxBytes && total > maxBytes) {
        ctrl.abort();
        throw new FetchError(`too large (> ${formatBytes(maxBytes)})`, { code: 'TOO_LARGE' });
      }
      chunks.push(chunk);
    }

    const rawContentType = res.headers.get('content-type') ?? '';
    return {
      status: res.status,
      finalUrl: res.url || url,
      rawContentType,
      contentType: rawContentType.split(';')[0].trim().toLowerCase(),
      body: Buffer.concat(chunks),
    };
  } catch (err) {
    if (err instanceof FetchError) throw err;
    if (timedOut) {
      throw new FetchError(`timeout after ${timeout}ms`, { retryable: true, code: 'ETIMEDOUT' });
    }
    const code = err?.cause?.code ?? err?.code;
    throw new FetchError(`network error${code ? ` (${code})` : `: ${err?.message ?? err}`}`, {
      retryable: !NON_RETRYABLE_CODES.has(code),
      code,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
