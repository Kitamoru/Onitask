// 188: POST /api/tasks/[id]/comments — валидация @упоминаний и запись в БД.
//
// Тест вызывает реальный Route Handler с замоканным Supabase: проверяет, что
//  · синтаксически битые/чужие id отклоняются до вставки;
//  · автор исключается из mentions;
//  · в insert и в ответ идут только валидированные id;
//  · без mentions запрос к workers для проверки не делается.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
}));
vi.mock('@core/supabase', () => ({
  createServerClient: vi.fn(),
}));

import { POST } from '@/app/api/tasks/[id]/comments/route';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';

const AUTHOR_ID = '22222222-2222-4222-8222-222222222222';
const MENTION_ID = '11111111-1111-4111-8111-111111111111';

type InsertPayload = Record<string, unknown>;

let inserted: InsertPayload[] = [];
let mentionLookups = 0;

function makeClient(options: {
  mentionRows?: Array<{ id: string }>;
  mentionError?: unknown;
} = {}) {
  const from = vi.fn((table: string) => {
    if (table === 'tasks') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { workspace_id: 'ws-1' }, error: null }),
          }),
        }),
      };
    }
    if (table === 'workers') {
      return {
        select: (cols: string) => {
          if (cols === 'id') {
            mentionLookups += 1;
            const chain: Record<string, unknown> = {};
            chain.eq = () => chain;
            chain.in = () => chain;
            chain.then = (resolve: (value: unknown) => unknown) =>
              resolve({
                data: options.mentionRows ?? [],
                error: options.mentionError ?? null,
              });
            return chain;
          }
          return {
            eq: () => ({
              maybeSingle: async () => ({
                data: { display_name: 'Автор', type: 'human' },
                error: null,
              }),
            }),
          };
        },
      };
    }
    if (table === 'task_comments') {
      return {
        insert: (payload: InsertPayload) => {
          inserted.push(payload);
          return {
            select: () => ({
              single: async () => ({
                data: {
                  id: 'comment-1',
                  created_at: '2026-12-26T10:00:00.000Z',
                  edited_at: null,
                  ref_task_id: null,
                  parent_id: null,
                  ...payload,
                },
                error: null,
              }),
            }),
          };
        },
      };
    }
    throw new Error(`unexpected table: ${table}`);
  });

  const channel = vi.fn(() => ({ send: vi.fn(async () => undefined) }));
  return { from, channel };
}

function mockRequest(body: Record<string, unknown>) {
  return {
    json: async () => body,
    headers: { get: () => null },
  } as unknown as NextRequest;
}

function setup(options: Parameters<typeof makeClient>[0] = {}) {
  vi.mocked(authenticateRequest).mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
    displayName: 'Tester',
  } as never);
  vi.mocked(extractInitData).mockResolvedValue('init-data');
  vi.mocked(isWorkspaceMember).mockResolvedValue(true);
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({ id: AUTHOR_ID } as never);
  const client = makeClient(options);
  vi.mocked(createServerClient).mockReturnValue(client as never);
  return client;
}

async function post(body: Record<string, unknown>) {
  return POST(mockRequest(body), {
    params: Promise.resolve({ id: 'task-1' }),
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  inserted = [];
  mentionLookups = 0;
});

describe('POST комментария с @упоминаниями (188)', () => {
  it('валидное упоминание сохраняется, дубль и автор отбрасываются', async () => {
    setup({ mentionRows: [{ id: MENTION_ID }] });
    const res = await post({
      text: '  Привет @Иван, посмотри  ',
      mentions: [MENTION_ID, MENTION_ID.toUpperCase(), AUTHOR_ID],
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(inserted).toHaveLength(1);
    expect(inserted[0].body).toBe('Привет @Иван, посмотри');
    expect(inserted[0].mentions).toEqual([MENTION_ID]);
    expect(json.item.payload.mentions).toEqual([MENTION_ID]);
    expect(mentionLookups).toBe(1);
  });

  it('без mentions не ходит в workers за проверкой и пишет пустой массив', async () => {
    setup();
    const res = await post({ text: 'Просто текст' });
    expect(res.status).toBe(200);
    expect(inserted[0].mentions).toEqual([]);
    expect(mentionLookups).toBe(0);
  });

  it('не-UUID в mentions → 400 до вставки', async () => {
    setup();
    const res = await post({ text: 'Привет', mentions: ['not-a-uuid'] });
    expect(res.status).toBe(400);
    expect(inserted).toHaveLength(0);
    await expect(res.json()).resolves.toEqual({ error: 'Некорректный ID упоминания' });
  });

  it('воркер не из воркспейса / агент / неактивный → 400 «Некорректные упоминания»', async () => {
    // Запрос вернул пустой список — значит id не активный human этого ws.
    setup({ mentionRows: [] });
    const res = await post({ text: 'Привет', mentions: [MENTION_ID] });
    expect(res.status).toBe(400);
    expect(inserted).toHaveLength(0);
    await expect(res.json()).resolves.toEqual({ error: 'Некорректные упоминания' });
  });

  it('ошибка БД при проверке упоминаний → 500, вставки нет', async () => {
    setup({ mentionError: new Error('boom') });
    const res = await post({ text: 'Привет', mentions: [MENTION_ID] });
    expect(res.status).toBe(500);
    expect(inserted).toHaveLength(0);
  });
});
