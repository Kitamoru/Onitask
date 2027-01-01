// P1-4: отозванный участник (is_active=false) не получает настройки KB.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({ authenticateRequest: vi.fn() }));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { POST } from '@/app/api/workspaces/[id]/settings/route';
import { authenticateRequest } from '@core/api-auth';
import { createServerClient } from '@core/supabase';

function request(body: Record<string, unknown>): NextRequest {
  return { json: async () => body } as unknown as NextRequest;
}

function emptyChain(): Record<string, any> {
  const c: Record<string, any> = {};
  c.select = () => c;
  c.eq = () => c;
  c.order = async () => ({ data: [], error: null });
  c.maybeSingle = async () => ({ data: null, error: null });
  return c;
}

const params = { params: Promise.resolve({ id: 'ws-1' }) };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequest).mockResolvedValue({ authenticated: true, profileId: 'profile-1' } as never);
});

describe('POST /api/workspaces/[id]/settings — P1-4', () => {
  it('без фильтра is_active=false воркер не проходит; с фильтром — 403', async () => {
    const workerEqs: Array<[string, unknown]> = [];
    const hasActiveFilter = () => workerEqs.some(([c, v]) => c === 'is_active' && v === true);
    const client = {
      from(table: string) {
        if (table === 'workers') {
          const c: Record<string, any> = {};
          c.select = () => c;
          c.eq = (col: string, val: unknown) => {
            workerEqs.push([col, val]);
            return c;
          };
          // Мок отдаёт строку только если маршрут реально применил фильтр:
          // без фильтра запрос «нашёл» бы отозванного участника и тест упал бы.
          c.maybeSingle = async () => ({ data: hasActiveFilter() ? null : { id: 'w-1' }, error: null });
          return c;
        }
        return emptyChain();
      },
    };
    vi.mocked(createServerClient).mockReturnValue(client as never);

    const res = await POST(request({ init_data: 'init' }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('forbidden');
    expect(workerEqs).toContainEqual(['is_active', true]);
  });

  it('активный участник получает настройки', async () => {
    const client = {
      from(table: string) {
        if (table === 'workers') {
          const c: Record<string, any> = {};
          c.select = () => c;
          c.eq = (col: string, val: unknown) => c;
          c.maybeSingle = async () => ({ data: { id: 'w-1' }, error: null });
          return c;
        }
        return emptyChain();
      },
    };
    vi.mocked(createServerClient).mockReturnValue(client as never);
    const res = await POST(request({ init_data: 'init' }), params);
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
  });
});
