// POST /api/tasks/import — preview/commit CSV/JSON, резолв исполнителей и спринтов.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@core/api-auth', () => ({
  authenticateRequest: vi.fn(),
  extractInitData: vi.fn(),
  isWorkspaceMember: vi.fn(),
  getActiveWorkerInWorkspace: vi.fn(),
}));
vi.mock('@core/supabase', () => ({ createServerClient: vi.fn() }));

import { POST } from '@/app/api/tasks/import/route';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
} from '@core/api-auth';
import { createServerClient } from '@core/supabase';

let inserts: Array<Array<Record<string, unknown>>> = [];

function makeClient() {
  const from = vi.fn((table: string) => {
    if (table === 'tasks') {
      return {
        insert: vi.fn(async (chunk: Array<Record<string, unknown>>) => {
          inserts.push(chunk);
          return { error: null };
        }),
      };
    }
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = () => chain;
    chain.then = (resolve: (v: unknown) => unknown) =>
      resolve(
        table === 'workers'
          ? { data: [{ id: 'worker-1', display_name: 'Иван' }], error: null }
          : table === 'sprints'
            ? { data: [{ id: 'sprint-1', name: 'Спринт 1' }], error: null }
            : { data: [], error: null },
      );
    return chain;
  });
  return { from };
}

function request(body: Record<string, unknown>) {
  return { json: async () => body } as unknown as NextRequest;
}

async function call(body: Record<string, unknown>) {
  return POST(request(body));
}

beforeEach(() => {
  vi.clearAllMocks();
  inserts = [];
  vi.mocked(authenticateRequest).mockResolvedValue({
    authenticated: true,
    profileId: 'profile-1',
  } as never);
  vi.mocked(extractInitData).mockResolvedValue('init');
  vi.mocked(isWorkspaceMember).mockResolvedValue(true);
  vi.mocked(getActiveWorkerInWorkspace).mockResolvedValue({
    id: 'actor-1',
    workspace_id: 'ws-1',
    source_id: 'profile-1',
    type: 'human',
    role: 'member',
  } as never);
  vi.mocked(createServerClient).mockReturnValue(makeClient() as never);
});

describe('POST /api/tasks/import', () => {
  const CSV = [
    'title,description,column,priority,deadline,tags,assignee_name,sprint_name',
    '"Задача, с запятой","Описание",in_progress,high,2027-01-15T10:00:00Z,"срочно;бекенд",Иван,Спринт 1',
    ',без названия,backlog,low,,,Неизвестный,',
  ].join('\n');

  it('preview: отчёт по строкам без записи в БД', async () => {
    const res = await call({
      workspace_id: 'ws-1',
      format: 'csv',
      content: CSV,
      mode: 'preview',
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.total).toBe(2);
    expect(json.valid).toBe(1);
    expect(json.errors).toHaveLength(1);
    expect(json.errors[0]).toMatchObject({ row: 3 });
    expect(inserts).toHaveLength(0);
    expect(json.preview[0].title).toBe('Задача, с запятой');
  });

  it('commit: вставляет нормализованные строки с тегами, исполнителем и спринтом', async () => {
    const res = await call({
      workspace_id: 'ws-1',
      format: 'csv',
      content: 'title,tags,assignee_name,sprint_name\nЗадача,"срочно;бекенд",Иван,Спринт 1\n',
      mode: 'commit',
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.imported).toBe(1);
    expect(inserts).toHaveLength(1);
    expect(inserts[0][0]).toMatchObject({
      workspace_id: 'ws-1',
      title: 'Задача',
      column: 'backlog',
      priority: 'medium',
      tags: ['срочно', 'бекенд'],
      assigned_to: 'worker-1',
      sprint_id: 'sprint-1',
      source: 'manual',
      created_by: 'actor-1',
      metadata: { imported: true, import_format: 'csv' },
    });
  });

  it('commit с ошибками в строках → 400 и ничего не вставляет', async () => {
    const res = await call({
      workspace_id: 'ws-1',
      format: 'csv',
      content: 'title\n\n,пусто\n',
      mode: 'preview',
    });
    expect(res.status).toBe(200);
    const preview = await res.json();
    expect(preview.errors.length).toBe(1);

    const res2 = await call({
      workspace_id: 'ws-1',
      format: 'csv',
      content: ',пусто\n',
      mode: 'commit',
    });
    expect(res2.status).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  it('JSON-формат (массив задач) и предупреждения о ненайденном исполнителе', async () => {
    const res = await call({
      workspace_id: 'ws-1',
      format: 'json',
      content: JSON.stringify([{ title: 'JSON задача', assignee_name: 'Нет такого' }]),
      mode: 'preview',
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.valid).toBe(1);
    expect(json.warnings.length).toBe(1);
  });

  it('400: CSV без title, пустой файл; 403 не-члену', async () => {
    let res = await call({
      workspace_id: 'ws-1',
      format: 'csv',
      content: 'name\nЗадача\n',
      mode: 'preview',
    });
    expect(res.status).toBe(400);

    res = await call({ workspace_id: 'ws-1', format: 'json', content: '[]', mode: 'preview' });
    expect(res.status).toBe(400);

    vi.mocked(isWorkspaceMember).mockResolvedValue(false);
    res = await call({
      workspace_id: 'ws-foreign',
      format: 'json',
      content: JSON.stringify([{ title: 'x' }]),
      mode: 'preview',
    });
    expect(res.status).toBe(403);
  });
});
