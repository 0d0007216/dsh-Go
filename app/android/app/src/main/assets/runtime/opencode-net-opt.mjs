// Exclusive network, connection-pool & SSE first-chunk guard for OpenCode Go (opencode.ai / *.opencode.ai).
// Official DeepSeek API (api.deepseek.com) and all other hosts pass straight through untouched.
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs';
import { existsSync } from 'node:fs';

try {
  const STATUS_PATH = process.env.DSH_OPENCODE_STATUS_PATH || '/tmp/dsh-opencode-net-opt.status';
  const status = {
    version: 'v12-h2',
    agentLoaded: false,
    agentSource: 'none',
    prewarmed: false,
    prewarmMs: -1,
    requests: 0,
    retries: 0,
    sseFirstChunkRetries: 0,
    lastError: '',
    updatedAt: '',
  };

  let statusWriteInFlight = false;
  let statusWriteQueued = false;
  const flushStatus = () => {
    status.updatedAt = new Date().toISOString();
    if (statusWriteInFlight) {
      statusWriteQueued = true;
      return;
    }
    statusWriteInFlight = true;
    try {
      writeFile(STATUS_PATH, JSON.stringify(status, null, 2) + '\n', () => {
        statusWriteInFlight = false;
        if (statusWriteQueued) {
          statusWriteQueued = false;
          flushStatus();
        }
      });
    } catch {
      statusWriteInFlight = false;
    }
  };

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

  const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 529]);
  const BACKOFF_MS = [150, 400, 800, 1500];
  const TRANSIENT_CODES = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNABORTED',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT', 'UND_ERR_ABORTED', 'UND_ERR_DESTROYED',
    'ENETUNREACH', 'EHOSTUNREACH',
  ]);
  const TRANSIENT_MSG_RE = /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|other side closed|terminated|Premature close|network|TLS|SSL|bad record mac|EPIPE|EAI_AGAIN/i;
  const SSE_ERROR_HINT_RE = /overloaded|rate[_\s-]?limit|upstream|timeout|timed out|unavailable|internal|bad gateway|gateway|try again|busy|temporar|50[0234]|52[0-9]|429/i;

  const isTransientError = (err) => {
    if (!err) return false;
    if (err.name === 'AbortError') return false;
    const code = err.code || err.cause?.code || '';
    if (code && TRANSIENT_CODES.has(code)) return true;
    const msg = `${err.message || ''} ${err.cause?.message || ''}`;
    return TRANSIENT_MSG_RE.test(msg);
  };

  const errorTag = (err) => {
    const code = err?.code || err?.cause?.code;
    if (code) return String(code);
    const name = err?.name || 'Error';
    const msg = String(err?.message || '').slice(0, 60);
    return msg ? `${name}: ${msg}` : name;
  };

  const retryDelayFor = (attempt, res) => {
    if (res) {
      const ra = res.headers?.get?.('retry-after');
      if (ra && /^\d+(\.\d+)?$/.test(ra.trim())) {
        const ms = Math.round(Number(ra.trim()) * 1000);
        if (Number.isFinite(ms) && ms > 0) {
          return Math.min(3000, Math.max(150, ms));
        }
      }
    }
    return BACKOFF_MS[attempt] ?? BACKOFF_MS[BACKOFF_MS.length - 1];
  };

  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const jitter = Math.floor(Math.random() * 60);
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

  // Resolve matching undici.fetch + Agent from DSH's actual runtime tree.
  // In Node 24, passing an external undici Agent to built-in globalThis.fetch throws UND_ERR_INVALID_ARG;
  // always pair undici.Agent with the SAME module's undici.fetch!
  const reqFromSelf = createRequire(import.meta.url);
  let transportPromise = null;
  const loadUndiciTransport = async () => {
    const candidates = [];
    if (process.env.DSH_OPENCODE_UNDICI_PATH) {
      candidates.push({ label: 'env', fn: () => reqFromSelf(process.env.DSH_OPENCODE_UNDICI_PATH) });
    }
    if (process.argv[1]) {
      candidates.push({
        label: 'argv1',
        fn: () => createRequire(process.argv[1])('undici'),
      });
    }
    const fixedPaths = [
      '/opt/dsh/lib/node_modules/@deepseek-ai/dsh/node_modules/undici',
      '/opt/dsh/lib/node_modules/undici',
      '/opt/dsh/node_modules/undici',
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/undici',
      '/root/.dsh/profiles/web/node_modules/undici',
    ];
    for (const p of fixedPaths) {
      if (existsSync(p)) {
        candidates.push({ label: p, fn: () => reqFromSelf(p) });
      }
    }
    candidates.push({ label: 'dynamic-import', fn: () => import('undici') });

    for (const cand of candidates) {
      try {
        const mod = await cand.fn();
        const Agent = mod?.Agent || mod?.default?.Agent;
        const undiciFetch = mod?.fetch || mod?.default?.fetch;
        if (typeof Agent === 'function' && typeof undiciFetch === 'function') {
          const agent = new Agent({
            allowH2: true,
            keepAliveTimeout: 25_000,
            keepAliveMaxTimeout: 55_000,
            headersTimeout: 90_000,
            bodyTimeout: 300_000,
            pipelining: 1,
            connect: { family: 4, autoSelectFamily: false, timeout: 12_000 },
          });
          status.agentLoaded = true;
          status.agentSource = cand.label;
          flushStatus();
          // Non-blocking TLS/H2 pre-warm for opencode.ai so the very first user turn skips cold handshake.
          if (!globalThis.__dshOpenCodeSkipPrewarm) {
            const t0 = Date.now();
            Promise.resolve(undiciFetch('https://opencode.ai/zen/go/v1/models', {
              method: 'HEAD',
              dispatcher: agent,
              signal: AbortSignal.timeout(5_000),
            })).then(async (r) => {
              try { await r?.body?.cancel?.(); } catch {}
              status.prewarmed = true;
              status.prewarmMs = Date.now() - t0;
              flushStatus();
            }).catch(() => {});
          }
          return { agent, fetch: undiciFetch };
        }
      } catch {
        // Try next candidate.
      }
    }
    status.agentLoaded = false;
    status.agentSource = 'native-fallback';
    flushStatus();
    return null;
  };

  const getOpenCodeTransport = () => {
    if (!transportPromise) {
      transportPromise = loadUndiciTransport();
    }
    return transportPromise;
  };

  const textDecoder = new TextDecoder('utf-8', { fatal: false });
  const isTransientJsonErrorChunk = (chunk) => {
    if (!chunk) return false;
    let text;
    try {
      text = textDecoder.decode(chunk).trim();
    } catch {
      return false;
    }
    if (!text.startsWith('{') || text.startsWith('data:') || text.startsWith(':')) {
      return false;
    }
    if (!text.includes('"error"')) return false;
    return SSE_ERROR_HINT_RE.test(text);
  };

  // Eagerly resolve transport in background (never blocks startup) so status file populates immediately.
  getOpenCodeTransport().catch(() => {});

  const nativeFetch = globalThis.fetch;
  if (typeof nativeFetch === 'function' && !globalThis.__dshOpenCodeNetOptInstalled) {
    globalThis.__dshOpenCodeNetOptInstalled = true;
    globalThis.fetch = async function patchedFetch(input, init) {
      // Zero-overhead passthrough for official DeepSeek API & all non-opencode.ai domains.
      if (!hostMatches(input)) {
        return nativeFetch.call(this, input, init);
      }

      status.requests += 1;
      const signal = init?.signal || (input && typeof input === 'object' ? input.signal : undefined);
      const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
      const canCloneReq = isRequestObj && !input.bodyUsed;
      const body = init?.body;
      const isStreamBody = body && typeof body === 'object' && typeof body.getReader === 'function';
      const maxRetries = (isStreamBody || (isRequestObj && !canCloneReq)) ? 0 : BACKOFF_MS.length;
      const useCustomTransport = !globalThis.__dshOpenCodeUseNativeFetchOnly;
      const transport = useCustomTransport ? await getOpenCodeTransport() : null;

      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const reqInput = canCloneReq ? input.clone() : input;
          const res = transport
            ? await transport.fetch(reqInput, { ...(init || {}), dispatcher: transport.agent })
            : await nativeFetch.call(this, reqInput, init);

          if (attempt < maxRetries && RETRYABLE_STATUS.has(res.status) && !signal?.aborted) {
            status.retries += 1;
            status.lastError = `HTTP ${res.status}`;
            flushStatus();
            try { await res.body?.cancel?.(); } catch {}
            await sleep(retryDelayFor(attempt, res), signal);
            continue;
          }

          // SSE first-chunk guard: catch Cloudflare HTTP 200 streams that die or return JSON error before chunk 1.
          const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
          if (res.ok && ct.includes('text/event-stream') && res.body && attempt < maxRetries && !signal?.aborted) {
            const reader = res.body.getReader();
            let first;
            try {
              first = await reader.read();
            } catch (readErr) {
              try { await reader.cancel?.(); } catch {}
              if (!signal?.aborted && isTransientError(readErr)) {
                status.retries += 1;
                status.sseFirstChunkRetries += 1;
                status.lastError = `SSE-first:${errorTag(readErr)}`;
                flushStatus();
                await sleep(retryDelayFor(attempt, null), signal);
                continue;
              }
              throw readErr;
            }

            if (first.done) {
              status.retries += 1;
              status.sseFirstChunkRetries += 1;
              status.lastError = 'SSE-empty';
              flushStatus();
              await sleep(retryDelayFor(attempt, null), signal);
              continue;
            }

            if (isTransientJsonErrorChunk(first.value)) {
              try { await reader.cancel?.(); } catch {}
              status.retries += 1;
              status.sseFirstChunkRetries += 1;
              status.lastError = 'SSE-json-error';
              flushStatus();
              await sleep(retryDelayFor(attempt, null), signal);
              continue;
            }

            const stream = new ReadableStream({
              start(controller) {
                if (first.value !== undefined) controller.enqueue(first.value);
              },
              async pull(controller) {
                try {
                  const next = await reader.read();
                  if (next.done) controller.close();
                  else controller.enqueue(next.value);
                } catch (err) {
                  controller.error(err);
                }
              },
              cancel(reason) {
                return reader.cancel(reason);
              },
            });
            return new Response(stream, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
            });
          }

          flushStatus();
          return res;
        } catch (err) {
          lastErr = err;
          if (signal?.aborted || attempt >= maxRetries || !isTransientError(err)) {
            status.lastError = errorTag(err);
            flushStatus();
            throw err;
          }
          status.retries += 1;
          status.lastError = errorTag(err);
          flushStatus();
          await sleep(retryDelayFor(attempt, null), signal);
        }
      }
      throw lastErr;
    };
  }
} catch {
  // Never block DSH startup if optional optimization cannot initialize.
}
