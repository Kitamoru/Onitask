import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@/lib/telegram/validate', () => ({
  validateTelegramInitData: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { POST } from '@/app/api/workspaces/route';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import { createServerClient } from '@core/supabase';

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

describe('POST /api/workspaces — новая доска становится активной', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test-token');
    vi.mocked(validateTelegramInitData).mockResolvedValue({
      valid: true,
      user: { id: 1, first_name: 'Tester' },
    } as never);
  });

  it('обновляет profiles.last_active_workspace_id на созданную доску', async () => {
    const profileUpdateEq = vi.fn(async () => ({ error: null }));
    const profileUpdate = vi.fn(() => ({ eq: profileUpdateEq }));
    const upsert = vi.fn(async () => ({ error: null }));
    const workerInsert = vi.fn(async () => ({ error: null }));

    const from = vi.fn((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: async () => ({
                data: { id: 'profile-1', telegram_id: 1, display_name: 'Tester', avatar_url: null },
                error: null,
              }),
            })),
          })),
          update: profileUpdate,
        };
      }
      if (table === 'workspaces') {
        return {
          insert: vi.fn(() => ({
            select: vi.fn(() => ({
              single: async () => ({
                data: { id: 'ws-new', name: 'Новая доска', slug: 'newb', task_prefix: 'NEWB' },
                error: null,
              }),
            })),
          })),
        };
      }
      if (table === 'workers') {
        return { insert: workerInsert };
      }
      if (table === 'workspace_settings') {
        return { upsert };
      }
      return {};
    });

    vi.mocked(createServerClient).mockReturnValue({
      from,
      storage: { from: vi.fn() },
    } as never);

    const response = await POST(
      request({ init_data: 'init', name: 'Новая доска', slug: 'newb' }),
    );

    expect(response.status).toBe(200);
    expect(profileUpdate).toHaveBeenCalledWith({ last_active_workspace_id: 'ws-new' });
    expect(profileUpdateEq).toHaveBeenCalledWith('id', 'profile-1');
    expect(workerInsert).toHaveBeenCalled();
  });
});
