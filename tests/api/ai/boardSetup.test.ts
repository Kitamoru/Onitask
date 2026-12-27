import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const mockAnalyze = vi.hoisted(() => vi.fn());
vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
});

vi.mock('@/lib/telegram/validate', () => ({
  validateTelegramInitData: vi.fn(async (initData: string) => ({
    valid: initData === 'valid-init',
    user: initData === 'valid-init' ? { id: 42 } : null,
    error: initData === 'valid-init' ? undefined : 'invalid_init_data',
  })),
}));
vi.mock('@/lib/ai/boardSetup', () => ({
  analyzeBoardSetup: mockAnalyze,
  BOARD_SETUP_MAX_CONTEXT_LENGTH: 2500,
}));

import { POST } from '@/app/api/ai/board-setup/route';

function request(body: Record<string, unknown>): NextRequest {
  return {
    json: async () => body,
  } as unknown as NextRequest;
}

const RESULT = {
  summary: 'Кратко',
  settings: {
    sprint_enabled: true,
    story_points_enabled: false,
    cognitive_budget_enabled: false,
    deadline_signals_enabled: false,
  },
  fallback: false,
  provider_used: 'neuraldeep',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockAnalyze.mockResolvedValue(RESULT);
});

describe('POST /api/ai/board-setup', () => {
  it('возвращает результат анализа и передаёт обрезанные поля', async () => {
    const res = await POST(request({ init_data: 'valid-init', name: ' Разработка ', context: '  Работаем спринтами  ' }));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(RESULT);
    expect(mockAnalyze).toHaveBeenCalledWith({ name: 'Разработка', context: 'Работаем спринтами' });
  });

  it('отклоняет невалидную авторизацию и слишком длинный контекст', async () => {
    const noAuth = await POST(request({ init_data: 'bad', context: 'текст' }));
    expect(noAuth.status).toBe(401);

    const long = await POST(request({ init_data: 'valid-init', context: 'x'.repeat(2501) }));
    expect(long.status).toBe(400);
    expect((await long.json()).error).toBe('context_too_long');
    expect(mockAnalyze).not.toHaveBeenCalled();

    const notString = await POST(request({ init_data: 'valid-init', context: 123 }));
    expect(notString.status).toBe(400);
  });

  it('пустой контекст не ломает роут', async () => {
    const res = await POST(request({ init_data: 'valid-init', name: 'Доска' }));
    expect(res.status).toBe(200);
    expect(mockAnalyze).toHaveBeenCalledWith({ name: 'Доска', context: '' });
  });
});
