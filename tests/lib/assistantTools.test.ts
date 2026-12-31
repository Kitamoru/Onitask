import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  webSearchExecute: vi.fn(async () => ({
    ok: true,
    query: 'q',
    provider: 'mock',
    results: [{ title: 't', url: 'https://example.com', snippet: 's' }],
  })),
  webFetchExecute: vi.fn(async () => ({
    ok: true,
    url: 'https://example.com',
    status: 200,
    content_type: 'text/html',
    title: 't',
    text: 'body',
    truncated: false,
  })),
}));

vi.mock('../../supabase/functions/agent-runtime/webTools', () => ({
  createWebSearchTool: () => ({
    name: 'web_search',
    description: 'mock search',
    parameters: { type: 'object' },
    execute: mocks.webSearchExecute,
  }),
  createWebFetchTool: () => ({
    name: 'web_fetch',
    description: 'mock fetch',
    parameters: { type: 'object' },
    execute: mocks.webFetchExecute,
  }),
}));
vi.mock('../../lib/domain/agent/searchDocs', () => ({ searchDocs: vi.fn() }));
vi.mock('../../lib/domain/agent/getDoc', () => ({ getDoc: vi.fn() }));
vi.mock('../../lib/domain/agent/findTasks', () => ({ findTasks: vi.fn() }));
vi.mock('../../lib/domain/agent/getTaskContext', () => ({ getTaskContext: vi.fn() }));

import { createAssistantToolRegistry } from '../../src/lib/server/assistant/tools';
import { ASSISTANT_DEFAULTS } from '../../src/lib/server/assistant/policy';

function makeRegistry(overrides: Partial<Parameters<typeof createAssistantToolRegistry>[0]> = {}) {
  return createAssistantToolRegistry({
    workspaceId: 'ws-1',
    agentName: 'Onitask',
    role: 'member',
    policy: 'kb_only',
    webEnabled: true,
    filesEnabled: false,
    deadlineAt: Date.now() + 30_000,
    ...overrides,
  });
}

describe('assistant tool registry limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses raised tool limit and separate web sublimits', () => {
    expect(ASSISTANT_DEFAULTS.maxToolCalls).toBe(6);
    expect(ASSISTANT_DEFAULTS.maxWebSearchCalls).toBe(1);
    expect(ASSISTANT_DEFAULTS.maxWebFetchCalls).toBe(1);
  });

  it('dedups identical calls and enforces web_search/web_fetch sublimits', async () => {
    const registry = makeRegistry();
    const first = await registry.execute('web_search', { query: 'релизы' });
    const duplicate = await registry.execute('web_search', { query: 'релизы' });
    expect(duplicate).toBe(first);
    expect(mocks.webSearchExecute).toHaveBeenCalledTimes(1);

    const overLimitSearch = JSON.parse(await registry.execute('web_search', { query: 'другое' }));
    expect(overLimitSearch.ok).toBe(false);
    expect(overLimitSearch.error).toBe('web_limit');
    expect(mocks.webSearchExecute).toHaveBeenCalledTimes(1);

    const firstFetch = await registry.execute('web_fetch', { url: 'https://example.com/a' });
    const dupFetch = await registry.execute('web_fetch', { url: 'https://example.com/a' });
    expect(dupFetch).toBe(firstFetch);
    expect(mocks.webFetchExecute).toHaveBeenCalledTimes(1);
    const overLimitFetch = JSON.parse(await registry.execute('web_fetch', { url: 'https://example.com/b' }));
    expect(overLimitFetch.error).toBe('web_limit');
    expect(mocks.webFetchExecute).toHaveBeenCalledTimes(1);
  });

  it('exposes write tools only for edit/edit_delete and rejects them in read_only', async () => {
    const readOnly = makeRegistry({ policy: 'kb_and_board', webEnabled: false });
    expect(readOnly.definitions.map((tool) => tool.name)).not.toContain('create_task');
    const denied = JSON.parse(await readOnly.execute('create_task', { title: 'x' }));
    expect(denied.error).toBe('tool_not_allowed');

    const edit = makeRegistry({ policy: 'kb_and_board', accessMode: 'edit', webEnabled: false });
    const editNames = edit.definitions.map((tool) => tool.name);
    expect(editNames).toEqual(expect.arrayContaining(['create_task', 'update_task', 'add_comment']));
    expect(editNames).not.toContain('delete_task');

    const editDelete = makeRegistry({
      policy: 'kb_and_board',
      accessMode: 'edit_delete',
      webEnabled: false,
    });
    expect(editDelete.definitions.map((tool) => tool.name)).toContain('delete_task');
  });

  it('still rejects tools outside the allowlist', async () => {
    const registry = makeRegistry();
    const res = JSON.parse(await registry.execute('create_task', { title: 'x' }));
    expect(res.ok).toBe(false);
    expect(res.error).toBe('tool_not_allowed');
    const names = registry.definitions.map((tool) => tool.name);
    expect(names).toEqual(['search_docs', 'get_doc', 'web_search', 'web_fetch']);
    expect(names).not.toContain('get_tasks_by_column');
  });
});
