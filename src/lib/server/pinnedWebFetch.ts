// src/lib/server/pinnedWebFetch.ts
// P1-5 (Q1, Variant 1): Node-путь ассистента — pinned fetch через undici.
// TCP-соединение идёт только на проверенный IP (custom lookup), а Host/SNI
// и проверка TLS-сертификата остаются привязанными к исходному URL.

import { Agent, fetch as undiciFetch } from 'undici';

export type PinnedFetchImpl = (
  url: string,
  init: Record<string, unknown>,
  validatedIps: string[],
) => Promise<Response>;

function familyOf(ip: string): 4 | 6 {
  return ip.includes(':') ? 6 : 4;
}

function makeLookup(ip: string) {
  const family = familyOf(ip);
  return (hostname: string, options: unknown, callback?: unknown) => {
    let opts: any = options;
    let cb: any = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (typeof cb !== 'function') return;
    if (opts && opts.all) {
      cb(null, [{ address: ip, family }]);
      return;
    }
    cb(null, ip, family);
  };
}

export function createNodePinnedFetch(): PinnedFetchImpl {
  return async function pinnedFetch(url, init, validatedIps) {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error('pinned_fetch_bad_protocol');
    }
    if (target.username || target.password) {
      throw new Error('pinned_fetch_credentials');
    }
    const ips = Array.isArray(validatedIps)
      ? validatedIps
          .filter((ip) => typeof ip === 'string' && ip.trim())
          .map((ip) => ip.trim().replace(/^\[|\]$/g, ''))
      : [];
    if (ips.length === 0) throw new Error('pinned_fetch_no_validated_ips');

    const signal = (init as { signal?: AbortSignal } | undefined)?.signal;
    const abortErr = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    if (signal?.aborted) throw abortErr();

    let lastError: unknown = null;
    for (const ip of ips) {
      if (signal?.aborted) throw abortErr();
      const agent = new Agent({
        connect: { lookup: makeLookup(ip) },
        headersTimeout: 30_000,
        bodyTimeout: 30_000,
      } as any);
      let closed = false;
      let safetyTimer: ReturnType<typeof setTimeout> | null = null;
      const destroyAgent = () => {
        if (safetyTimer !== null) {
          clearTimeout(safetyTimer);
          safetyTimer = null;
        }
        if (closed) return;
        closed = true;
        try {
          void agent.destroy().catch(() => {});
        } catch {}
      };
      let handedOff = false;
      try {
        const response = await undiciFetch(url, {
          ...(init as any),
          dispatcher: agent,
        } as any);
        const body = response.body;
        if (!body || response.status === 204 || response.status === 205 || response.status === 304) {
          handedOff = true;
          destroyAgent();
          return response as unknown as Response;
        }
        safetyTimer = setTimeout(destroyAgent, 20_000);
        const reader = body.getReader();
        const wrapped = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                destroyAgent();
                controller.close();
                return;
              }
              if (value) controller.enqueue(value);
            } catch (err) {
              destroyAgent();
              controller.error(err);
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } catch {}
            destroyAgent();
          },
        });
        const headers = new Headers();
        response.headers.forEach((value, name) => headers.set(name, value));
        handedOff = true;
        return new Response(wrapped, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch (err) {
        if (!handedOff) destroyAgent();
        lastError = err;
        if ((err as { name?: string } | null)?.name === 'AbortError') throw err;
      }
    }
    throw lastError ?? new Error('pinned_fetch_failed');
  };
}
