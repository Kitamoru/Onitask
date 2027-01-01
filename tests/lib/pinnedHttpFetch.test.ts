// P1-5: unit-тесты Edge pinned HTTP/1.1 клиента с моком Deno.connect/startTls.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDenoPinnedFetch,
  parseChunkSizeLine,
  parseHttpHead,
} from '../../supabase/functions/_shared/pinnedHttpFetch';

const encoder = new TextEncoder();

function makeSocket(rawText: string, opts: { chunkSize?: number } = {}) {
  const raw = encoder.encode(rawText);
  let offset = 0;
  const writes: Uint8Array[] = [];
  const closed = vi.fn();
  const handshake = vi.fn(async () => ({ alpnProtocol: 'http/1.1' }));
  const socket: any = {
    read: vi.fn(async (buf: Uint8Array) => {
      if (offset >= raw.length) return null;
      const take = Math.min(buf.length, raw.length - offset, opts.chunkSize ?? 11);
      buf.set(raw.subarray(offset, offset + take), 0);
      offset += take;
      return take;
    }),
    write: vi.fn(async (data: Uint8Array) => {
      writes.push(data.slice());
      return data.length;
    }),
    close: closed,
    handshake,
    writes,
    closed,
  };
  return socket;
}

function denoMock(overrides: Record<string, unknown> = {}) {
  return {
    resolveDns: vi.fn(async () => []),
    connect: vi.fn(),
    startTls: vi.fn(),
    ...overrides,
  };
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createDenoPinnedFetch — pinned HTTP/1.1', () => {
  it('HTTP: соединяется с validated IP, шлёт Host/path, читает Content-Length', async () => {
    const socket = makeSocket(
      'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello',
    );
    const connect = vi.fn(async () => socket);
    vi.stubGlobal('Deno', denoMock({ connect }));
    const pinned = createDenoPinnedFetch();
    const res = await pinned(
      'http://example.com:8080/path?x=1',
      { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'UA', Accept: 'text/plain' } },
      ['93.184.216.34'],
    );
    expect(connect).toHaveBeenCalledWith({ hostname: '93.184.216.34', port: 8080 });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello');
    const requestText = new TextDecoder().decode(concatBytes(socket.writes));
    expect(requestText).toContain('GET /path?x=1 HTTP/1.1\r\n');
    expect(requestText.toLowerCase()).toContain('host: example.com:8080\r\n');
    expect(requestText.toLowerCase()).toContain('connection: close\r\n');
    expect(requestText.toLowerCase()).toContain('accept-encoding: identity\r\n');
    expect(socket.closed).toHaveBeenCalled();
  });

  it('HTTPS: SNI/ALPN по домену, handshake, chunked-декодирование', async () => {
    const tlsSocket = makeSocket(
      'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nHello\r\n6\r\n world\r\n0\r\n\r\n',
    );
    const rawConn = { close: vi.fn() };
    const connect = vi.fn(async () => rawConn);
    const startTls = vi.fn(async () => tlsSocket);
    vi.stubGlobal('Deno', denoMock({ connect, startTls }));
    const pinned = createDenoPinnedFetch();
    const res = await pinned(
      'https://example.com/',
      { method: 'GET', redirect: 'manual' },
      ['93.184.216.34'],
    );
    expect(connect).toHaveBeenCalledWith({ hostname: '93.184.216.34', port: 443 });
    expect(startTls).toHaveBeenCalledWith(rawConn, {
      hostname: 'example.com',
      alpnProtocols: ['http/1.1'],
    });
    expect(tlsSocket.handshake).toHaveBeenCalled();
    expect(await res.text()).toBe('Hello world');
    expect(tlsSocket.closed).toHaveBeenCalled();
  });

  it('3xx возвращается как есть без авторедиректа и с Location', async () => {
    const socket = makeSocket(
      'HTTP/1.1 302 Found\r\nLocation: https://next.example/x\r\nContent-Length: 0\r\n\r\n',
    );
    const connect = vi.fn(async () => socket);
    vi.stubGlobal('Deno', denoMock({ connect }));
    const pinned = createDenoPinnedFetch();
    const res = await pinned(
      'http://start.example/',
      { method: 'GET', redirect: 'manual' },
      ['93.184.216.34'],
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://next.example/x');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(socket.closed).toHaveBeenCalled();
  });

  it('перебирает validatedIps при ошибке подключения', async () => {
    const socket = makeSocket('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(socket);
    vi.stubGlobal('Deno', denoMock({ connect }));
    const pinned = createDenoPinnedFetch();
    const res = await pinned('http://example.com/', { method: 'GET' }, [
      '93.184.216.34',
      '93.184.216.35',
    ]);
    expect(connect.mock.calls.map((call) => (call[0] as { hostname: string }).hostname)).toEqual([
      '93.184.216.34',
      '93.184.216.35',
    ]);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('ошибка handshake (сертификат) прерывает запрос до отправки данных', async () => {
    const tlsSocket = makeSocket('');
    tlsSocket.handshake = vi.fn(async () => {
      throw new Error('invalid peer certificate: UnknownIssuer');
    });
    const connect = vi.fn(async () => ({ close: vi.fn() }));
    const startTls = vi.fn(async () => tlsSocket);
    vi.stubGlobal('Deno', denoMock({ connect, startTls }));
    const pinned = createDenoPinnedFetch();
    await expect(
      pinned('https://example.com/', { method: 'GET' }, ['93.184.216.34']),
    ).rejects.toThrow('invalid peer certificate');
    expect(tlsSocket.writes).toHaveLength(0);
    expect(tlsSocket.closed).toHaveBeenCalled();
  });

  it('уже отменённый AbortSignal не открывает соединение', async () => {
    const connect = vi.fn();
    vi.stubGlobal('Deno', denoMock({ connect }));
    const ac = new AbortController();
    ac.abort();
    const pinned = createDenoPinnedFetch();
    await expect(
      pinned('https://example.com/', { method: 'GET', signal: ac.signal }, ['93.184.216.34']),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(connect).not.toHaveBeenCalled();
  });

  it('parseChunkSizeLine и parseHttpHead', () => {
    expect(parseChunkSizeLine('1a;ext=1')).toBe(26);
    expect(parseChunkSizeLine('zz')).toBeNull();
    const parsed = parseHttpHead(
      'HTTP/1.1 201 Created\r\nContent-Type: text/plain\r\nX-Test: a\r\nX-Test: b\r\n\r\n',
    );
    expect(parsed.status).toBe(201);
    expect(parsed.statusText).toBe('Created');
    expect(parsed.headers.get('content-type')).toBe('text/plain');
    expect(parsed.headers.get('x-test')).toBe('a, b');
  });
});
