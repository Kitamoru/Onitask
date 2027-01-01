// @ts-nocheck
// supabase/functions/_shared/pinnedHttpFetch.ts
//
// P1-5 (Q1, Variant 1): minimal pinned HTTP/1.1 client for Supabase Edge Runtime.
//
// The caller resolves DNS and validates ALL A/AAAA answers (fail-closed) and
// passes validatedIps. This client connects the TCP socket ONLY to one of those
// IPs; TLS SNI/certificate verification and the Host header stay bound to the
// original URL hostname. Redirects are returned as-is (no auto-follow) and
// must be re-validated by the caller for each hop.

const READ_CHUNK_BYTES = 16 * 1024;
const MAX_RESPONSE_HEAD_BYTES = 32 * 1024;
const MAX_STATUS_LINE_BYTES = 1024;
const MAX_HEADER_LINE_BYTES = 8 * 1024;
const UNCONSUMED_BODY_TIMEOUT_MS = 20_000;

function abortError() {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err) {
  return Boolean(err && typeof err === 'object' && err.name === 'AbortError');
}

function getDeno() {
  const deno = globalThis.Deno;
  if (!deno || typeof deno.connect !== 'function' || typeof deno.resolveDns !== 'function') {
    throw new Error('pinned_fetch_runtime_unsupported');
  }
  return deno;
}

function raceAbort(promise, signal, onLateResolve) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise)
      .then((value) => {
        try {
          onLateResolve?.(value);
        } catch {}
      })
      .catch(() => {});
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortError());
      Promise.resolve(promise)
        .then((value) => {
          try {
            onLateResolve?.(value);
          } catch {}
        })
        .catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function indexOfBytes(haystack, needle, from = 0) {
  outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export function parseHttpHead(headText) {
  const normalized = String(headText).replace(/\r\n\r\n$/, '');
  const lines = normalized.split('\r\n');
  const statusLine = lines[0] || '';
  const match = /^HTTP\/\d\.\d\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
  if (!match) throw new Error('bad_status_line');
  const headers = new Map();
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (!name) continue;
    const prev = headers.get(name);
    headers.set(name, prev ? prev + ', ' + value : value);
  }
  return { status: Number(match[1]), statusText: match[2] || '', headers };
}

export function parseChunkSizeLine(line) {
  const sizeHex = String(line || '').split(';')[0].trim();
  if (!/^[0-9a-fA-F]+$/.test(sizeHex)) return null;
  const value = parseInt(sizeHex, 16);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

class SocketReader {
  constructor(conn, signal) {
    this.conn = conn;
    this.signal = signal;
    this.buf = new Uint8Array(0);
    this.pos = 0;
    this.eof = false;
  }

  available() {
    return this.buf.length - this.pos;
  }

  append(chunk) {
    if (this.pos > 0) {
      this.buf = this.buf.slice(this.pos);
      this.pos = 0;
    }
    if (this.buf.length === 0) {
      this.buf = chunk;
      return;
    }
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
  }

  async fill() {
    if (this.eof) return false;
    const tmp = new Uint8Array(READ_CHUNK_BYTES);
    const n = await raceAbort(this.conn.read(tmp), this.signal);
    if (n === null || n === undefined || n === 0) {
      this.eof = true;
      return false;
    }
    this.append(tmp.slice(0, n));
    return true;
  }

  async readHead(maxBytes) {
    const needle = [13, 10, 13, 10];
    while (true) {
      const idx = indexOfBytes(this.buf, needle, this.pos);
      if (idx >= 0) {
        const end = idx + 4;
        const out = this.buf.slice(this.pos, end);
        this.pos = end;
        if (this.pos === this.buf.length) {
          this.buf = new Uint8Array(0);
          this.pos = 0;
        }
        return out;
      }
      if (this.available() > maxBytes) throw new Error('response_headers_too_large');
      const ok = await this.fill();
      if (!ok) throw new Error(this.available() > 0 ? 'incomplete_response_headers' : 'empty_response');
    }
  }

  async readLine(maxBytes) {
    while (true) {
      const idx = indexOfBytes(this.buf, [13, 10], this.pos);
      if (idx >= 0) {
        const line = new TextDecoder().decode(this.buf.slice(this.pos, idx));
        this.pos = idx + 2;
        if (this.pos === this.buf.length) {
          this.buf = new Uint8Array(0);
          this.pos = 0;
        }
        return line;
      }
      if (this.available() > maxBytes) throw new Error('line_too_long');
      const ok = await this.fill();
      if (!ok) {
        if (this.available() === 0) return null;
        throw new Error('unexpected_eof');
      }
    }
  }

  async readUpTo(maxBytes) {
    if (maxBytes <= 0) return new Uint8Array(0);
    if (this.available() === 0) {
      const ok = await this.fill();
      if (!ok) return null;
    }
    const take = Math.min(maxBytes, this.available());
    const out = this.buf.slice(this.pos, this.pos + take);
    this.pos += take;
    if (this.pos === this.buf.length) {
      this.buf = new Uint8Array(0);
      this.pos = 0;
    }
    return out;
  }

  async readExact(n) {
    const chunks = [];
    let got = 0;
    while (got < n) {
      const part = await this.readUpTo(n - got);
      if (!part) throw new Error('unexpected_eof');
      chunks.push(part);
      got += part.length;
    }
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(n);
    let off = 0;
    for (const part of chunks) {
      out.set(part, off);
      off += part.length;
    }
    return out;
  }
}

function buildRequestHead(target, init) {
  const method = String(init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    throw new Error('pinned_fetch_method_not_supported');
  }
  const headers = new Map();
  const setHeader = (name, value) => {
    if (value === undefined || value === null) return;
    const lower = String(name).toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'transfer-encoding') {
      return;
    }
    headers.set(lower, String(value).replace(/[\r\n]+/g, ' '));
  };
  const raw = init?.headers;
  if (raw && typeof raw === 'object') {
    if (typeof raw.forEach === 'function' && !Array.isArray(raw)) {
      raw.forEach((value, name) => setHeader(name, value));
    } else {
      for (const [name, value] of Object.entries(raw)) setHeader(name, value);
    }
  }
  headers.set('host', target.host);
  headers.set('connection', 'close');
  if (!headers.has('user-agent')) headers.set('user-agent', 'OnitaskPinnedFetch/1.0');
  if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity');
  const path = (target.pathname || '/') + (target.search || '');
  const lines = [method + ' ' + path + ' HTTP/1.1'];
  for (const [name, value] of headers) lines.push(name + ': ' + value);
  return { method, bytes: new TextEncoder().encode(lines.join('\r\n') + '\r\n\r\n') };
}

async function connectIp(deno, ip, port) {
  if (!ip.includes(':')) {
    return await deno.connect({ hostname: ip, port });
  }
  try {
    return await deno.connect({ hostname: '[' + ip + ']', port });
  } catch (firstErr) {
    try {
      return await deno.connect({ hostname: ip, port });
    } catch {
      throw firstErr;
    }
  }
}

function buildResponseHeaders(rawHeaders, decompress) {
  const out = new Headers();
  const strip = new Set([
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'proxy-connection',
  ]);
  for (const [name, value] of rawHeaders.entries()) {
    if (strip.has(name)) continue;
    if (decompress && (name === 'content-encoding' || name === 'content-length')) continue;
    out.set(name, value);
  }
  return out;
}

async function performAttempt(deno, target, ip, request, signal) {
  let conn = null;
  let tls = null;
  let handedOff = false;
  try {
    const port = target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('invalid_port');
    conn = await raceAbort(connectIp(deno, ip, port), signal, (c) => {
      try {
        c.close();
      } catch {}
    });

    let socket = conn;
    if (target.protocol === 'https:') {
      const serverName = target.hostname.replace(/^\[|\]$/g, '');
      tls = await raceAbort(
        deno.startTls(conn, { hostname: serverName, alpnProtocols: ['http/1.1'] }),
        signal,
        (t) => {
          try {
            t.close();
          } catch {}
        },
      );
      if (typeof tls.handshake === 'function') {
        await raceAbort(tls.handshake(), signal);
      }
      socket = tls;
    }

    const bytes = request.bytes;
    let offset = 0;
    while (offset < bytes.length) {
      const written = await raceAbort(socket.write(bytes.subarray(offset)), signal);
      if (!written || written <= 0) throw new Error('write_failed');
      offset += written;
    }

    const reader = new SocketReader(socket, signal);
    let head = parseHttpHead(new TextDecoder().decode(await reader.readHead(MAX_RESPONSE_HEAD_BYTES)));
    let interim = 0;
    while (head.status >= 100 && head.status < 200 && interim < 3) {
      interim += 1;
      head = parseHttpHead(new TextDecoder().decode(await reader.readHead(MAX_RESPONSE_HEAD_BYTES)));
    }
    if (head.status >= 100 && head.status < 200) throw new Error('bad_status_line');

    const rawEncoding = (head.headers.get('content-encoding') || '').trim().toLowerCase();
    let decompress = null;
    if (rawEncoding === 'gzip' || rawEncoding === 'x-gzip') decompress = 'gzip';
    else if (rawEncoding === 'deflate') decompress = 'deflate';
    else if (rawEncoding && rawEncoding !== 'identity') {
      throw new Error('unsupported_content_encoding:' + rawEncoding);
    }

    const outHeaders = buildResponseHeaders(head.headers, decompress);
    const noBodyStatus = head.status === 204 || head.status === 205 || head.status === 304;
    const transferEncoding = (head.headers.get('transfer-encoding') || '').toLowerCase();
    const chunked = !noBodyStatus && transferEncoding.includes('chunked');
    const rawLength = head.headers.get('content-length');
    const contentLength =
      !noBodyStatus && !chunked && rawLength && /^\d+$/.test(rawLength.trim())
        ? Number(rawLength.trim())
        : null;

    if (signal && signal.aborted) throw abortError();
    if (request.method === 'HEAD' || noBodyStatus || contentLength === 0) {
      handedOff = true;
      try {
        socket.close();
      } catch {}
      return new Response(null, { status: head.status, statusText: head.statusText, headers: outHeaders });
    }

    let closed = false;
    let idleTimer = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = null;
      try {
        signal?.removeEventListener?.('abort', onAbort);
      } catch {}
      try {
        socket.close();
      } catch {}
    };
    const onAbort = () => cleanup();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    idleTimer = setTimeout(cleanup, UNCONSUMED_BODY_TIMEOUT_MS);

    let remaining = contentLength;
    let remainingChunk = 0;
    let done = false;
    const nextChunk = async () => {
      if (done) return null;
      if (chunked) {
        if (remainingChunk === 0) {
          const line = await reader.readLine(1024);
          if (line === null) throw new Error('unexpected_eof_in_chunked_body');
          const size = parseChunkSizeLine(line);
          if (size === null) throw new Error('bad_chunk_size');
          if (size === 0) {
            while (true) {
              const trailer = await reader.readLine(MAX_HEADER_LINE_BYTES);
              if (trailer === null || trailer === '') break;
            }
            done = true;
            return null;
          }
          remainingChunk = size;
        }
        const part = await reader.readUpTo(Math.min(remainingChunk, READ_CHUNK_BYTES));
        if (!part) throw new Error('unexpected_eof_in_chunk');
        remainingChunk -= part.length;
        if (remainingChunk === 0) {
          const crlf = await reader.readExact(2);
          if (crlf[0] !== 13 || crlf[1] !== 10) throw new Error('bad_chunk_terminator');
        }
        return part;
      }
      if (contentLength !== null) {
        if (remaining <= 0) {
          done = true;
          return null;
        }
        const part = await reader.readUpTo(Math.min(remaining, READ_CHUNK_BYTES));
        if (!part) throw new Error('unexpected_eof_in_body');
        remaining -= part.length;
        return part;
      }
      const part = await reader.readUpTo(READ_CHUNK_BYTES);
      if (!part) {
        done = true;
        return null;
      }
      return part;
    };

    let bodyStream = new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await nextChunk();
          if (chunk === null) {
            cleanup();
            controller.close();
            return;
          }
          if (chunk && chunk.length > 0) controller.enqueue(chunk);
        } catch (err) {
          cleanup();
          controller.error(err);
        }
      },
      cancel() {
        cleanup();
      },
    });

    if (decompress) {
      bodyStream = bodyStream.pipeThrough(new DecompressionStream(decompress));
    }

    handedOff = true;
    return new Response(bodyStream, {
      status: head.status,
      statusText: head.statusText,
      headers: outHeaders,
    });
  } catch (err) {
    if (!handedOff) {
      try {
        if (tls) tls.close();
        else if (conn) conn.close();
      } catch {}
    }
    throw err;
  }
}

/**
 * Returns a pinned fetch implementation for Edge web_fetch and pptx URL images.
 * Signature: (url, init, validatedIps) => Promise<Response>.
 */
export function createDenoPinnedFetch() {
  return async function pinnedFetch(url, init = {}, validatedIps) {
    const target = new URL(String(url));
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
    const signal = init && init.signal;
    if (signal && signal.aborted) throw abortError();
    const request = buildRequestHead(target, init);
    const deno = getDeno();
    let lastError = null;
    for (const ip of ips) {
      if (signal && signal.aborted) throw abortError();
      try {
        return await performAttempt(deno, target, ip, request, signal);
      } catch (err) {
        lastError = err;
        if (isAbortError(err)) throw err;
      }
    }
    throw lastError || new Error('pinned_fetch_failed');
  };
}
