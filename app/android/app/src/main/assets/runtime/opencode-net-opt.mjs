// Exclusive network & fast-retry optimizer for OpenCode Go (opencode.ai / *.opencode.ai).
// Official DeepSeek API and all other hosts pass straight through untouched.
try {
  const hostMatches = (rawUrl) => {
    try {
      const u = typeof rawUrl === 'string'
        ? new URL(rawUrl)
        : (rawUrl && typeof rawUrl.url === 'string' ? new URL(rawUrl.url) : (rawUrl instanceof URL ? rawUrl : null));
      if (!u) return false;
      const h = (u.hostname || '').toLowerCase();
      return h === 'opencode.ai' || h.endsWith('.opencode.ai');
    } catch {
      return false;
    }
  };

  // Optional IPv4-first DNS bias helps avoid broken IPv6 routes to Cloudflare on mobile carriers.
  import('node:dns').then((dns) => {
    try {
      if (typeof dns.setDefaultResultOrder === 'function') {
        dns.setDefaultResultOrder('ipv4first');
      }
    } catch {}
  }).catch(() => {});

  const RETRYABLE_STATUS = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525]);
  const BACKOFF_MS = [250, 600, 1200];
  const TRANSIENT_CODES = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_ABORTED', 'ENETUNREACH', 'EHOSTUNREACH',
  ]);

  const isTransientError = (err) => {
    if (!err) return false;
    if (err.name === 'AbortError') return false;
    const code = err.code || err.cause?.code || '';
    if (code && TRANSIENT_CODES.has(code)) return true;
    const msg = `${err.message || ''} ${err.cause?.message || ''}`;
    return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|other side closed|network|TLS|EPIPE|EAI_AGAIN/i.test(msg);
  };

  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const jitter = Math.floor(Math.random() * 80);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms + jitter);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  // Lazily build a dedicated undici dispatcher for opencode.ai only (short keep-alive avoids CF idle drop).
  let dispatcherPromise = null;
  const getOpenCodeDispatcher = () => {
    if (dispatcherPromise) return dispatcherPromise;
    dispatcherPromise = import('undici').then((u) => {
      const Agent = u?.Agent || u?.default?.Agent;
      if (!Agent) return undefined;
      return new Agent({
        keepAliveTimeout: 10_000,
        keepAliveMaxTimeout: 25_000,
        headersTimeout: 120_000,
        bodyTimeout: 300_000,
        pipelining: 1,
        connect: { family: 4, timeout: 15_000 },
      });
    }).catch(() => undefined);
    return dispatcherPromise;
  };

  const nativeFetch = globalThis.fetch;
  if (typeof nativeFetch === 'function' && !globalThis.__dshOpenCodeNetOptInstalled) {
    globalThis.__dshOpenCodeNetOptInstalled = true;
    globalThis.fetch = async function patchedFetch(input, init) {
      // Zero-overhead passthrough for official DeepSeek API & all non-opencode.ai domains.
      if (!hostMatches(input)) {
        return nativeFetch.call(this, input, init);
      }

      const signal = init?.signal || (input && typeof input === 'object' ? input.signal : undefined);
      const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
      const canCloneReq = isRequestObj && !input.bodyUsed;
      const body = init?.body;
      // Streams cannot be replayed safely; skip retries if body is a ReadableStream.
      const isStreamBody = body && typeof body === 'object' && typeof body.getReader === 'function';
      const maxRetries = (isStreamBody || (isRequestObj && !canCloneReq)) ? 0 : BACKOFF_MS.length;
      const dispatcher = await getOpenCodeDispatcher();

      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const reqInput = canCloneReq ? input.clone() : input;
          const reqInit = dispatcher ? { ...(init || {}), dispatcher } : init;
          const res = await nativeFetch.call(this, reqInput, reqInit);
          if (attempt < maxRetries && RETRYABLE_STATUS.has(res.status) && !signal?.aborted) {
            try { await res.body?.cancel?.(); } catch {}
            await sleep(BACKOFF_MS[attempt], signal);
            continue;
          }
          return res;
        } catch (err) {
          lastErr = err;
          if (signal?.aborted || attempt >= maxRetries || !isTransientError(err)) {
            throw err;
          }
          await sleep(BACKOFF_MS[attempt], signal);
        }
      }
      throw lastErr;
    };
  }
} catch {
  // Never block DSH startup if optional optimization cannot initialize.
}