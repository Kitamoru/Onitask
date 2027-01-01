// P1-5: Node pinned fetch (undici + custom lookup) против локального HTTP-сервера.
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodePinnedFetch } from '../../src/lib/server/pinnedWebFetch';

let server: Server | null = null;

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<number> {
  server = createServer(handler);
  await new Promise<void>((resolve) => {
    server!.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

afterEach(async () => {
  if (!server) return;
  const current = server;
  server = null;
  current.closeAllConnections?.();
  await new Promise<void>((resolve) => current.close(() => resolve()));
});

describe('createNodePinnedFetch', () => {
  it('идёт на validated IP, сохраняя Host/path, и читает тело', async () => {
    const seen: { url?: string; host?: string; accept?: string } = {};
    const port = await listen((req, res) => {
      seen.url = req.url;
      seen.host = req.headers.host;
      seen.accept = String(req.headers.accept ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pinned-ok');
    });
    const fetchPinned = createNodePinnedFetch();
    const res = await fetchPinned(
      'http://pinned.test:' + port + '/hello?x=1',
      { method: 'GET', redirect: 'manual', headers: { Accept: 'text/plain' } },
      ['127.0.0.1'],
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('pinned-ok');
    expect(seen.url).toBe('/hello?x=1');
    expect(seen.host).toBe('pinned.test:' + port);
    expect(seen.accept).toBe('text/plain');
  });

  it('возвращает 3xx без авторедиректа', async () => {
    const port = await listen((_req, res) => {
      res.writeHead(302, { location: 'https://next.example/x' });
      res.end();
    });
    const fetchPinned = createNodePinnedFetch();
    const res = await fetchPinned(
      'http://pinned.test:' + port + '/',
      { method: 'GET', redirect: 'manual' },
      ['127.0.0.1'],
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://next.example/x');
    try {
      await res.body?.cancel();
    } catch {}
  });

  it('уважает AbortSignal', async () => {
    const port = await listen(() => {
      // never respond
    });
    const fetchPinned = createNodePinnedFetch();
    const controller = new AbortController();
    const pending = fetchPinned(
      'http://pinned.test:' + port + '/hang',
      { method: 'GET', redirect: 'manual', signal: controller.signal },
      ['127.0.0.1'],
    );
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
