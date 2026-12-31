import { describe, it, expect, vi, afterEach } from 'vitest';
import { setMessageReaction } from '../../lib/bot';

describe('setMessageReaction', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends reaction as Telegram ReactionType array, not a bare string', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await setMessageReaction('123:test-token', -100500, 42, '👀');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const calls = fetchMock.mock.calls as any[];
    expect(String(calls[0][0])).toContain('/setMessageReaction');
    const body = JSON.parse(String(calls[0][1].body));
    expect(body).toEqual({
      chat_id: -100500,
      message_id: 42,
      reaction: [{ type: 'emoji', emoji: '👀' }],
    });
  });
});
