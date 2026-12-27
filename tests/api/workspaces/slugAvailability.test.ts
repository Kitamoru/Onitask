import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
});
vi.mock('@/lib/telegram/validate', () => ({
  validateTelegramInitData: vi.fn(async (initData: string) => ({
    valid: initData === 'valid-init',
    user: initData === 'valid-init' ? { id: 42 } : null,
  })),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { GET } from '@/app/api/workspaces/slug-availability/route';
import { createServerClient } from '@core/supabase';

function request(qs: string, initData = 'valid-init'): NextRequest {
  return {
    url: 'https://onitask.example/api/workspaces/slug-availability?' + qs,
    headers: { get: (name: string) => (name === 'x-telegram-init-data' ? initData : null) },
  } as unknown as NextRequest;
}

function installWorkspaces(rows: Array<{ slug: string; task_prefix?: string | null }>) {
  vi.mocked(createServerClient).mockReturnValue({
    from: vi.fn(() => ({ select: vi.fn(async () => ({ data: rows, error: null })) })),
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/workspaces/slug-availability', () => {
  it('говорит, что свободный префикс доступен', async () => {
    installWorkspaces([{ slug: 'razr', task_prefix: 'RAZR' }]);
    const res = await GET(request('slug=DOMO'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, available: true, suggestion: null });
  });

  it('при занятом slug/task_prefix предлагает альтернативу', async () => {
    installWorkspaces([
      { slug: 'razr', task_prefix: 'RAZR' },
      { slug: 'razs', task_prefix: 'RAZS' },
    ]);
    const res = await GET(request('slug=razr'));
    const json = await res.json();
    expect(json.available).toBe(false);
    expect(json.suggestion).toMatch(/^[A-Z]{4}$/);
    expect(['RAZR', 'RAZS']).not.toContain(json.suggestion);
  });

  it('проверяет формат slug и авторизацию', async () => {
    installWorkspaces([]);
    const bad = await GET(request('slug=RAZ1'));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('invalid_slug');

    const noAuth = await GET(request('slug=DOMO', ''));
    expect(noAuth.status).toBe(400);

    const invalid = await GET(request('slug=DOMO', 'bad'));
    expect(invalid.status).toBe(401);
  });
});
