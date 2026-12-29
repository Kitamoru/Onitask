// Минутный лимит toolExecutor учитывает платформенные медиа-инструменты.
import { describe, it, expect, vi } from 'vitest';
import { executeToolCall } from '../../supabase/functions/agent-runtime/toolExecutor';

const makeCtx = (supabase: unknown) => ({
  supabase,
  workspaceId: 'ws-1',
  taskId: 'task-1',
  executionId: 'exec-1',
  runId: 'run-1',
  agentName: 'agent-1',
  baseUrl: 'https://example.test',
  apiKey: 'secret',
  uploadedBy: 'worker-1',
});

describe('toolExecutor: учёт generate_image / convert_pdf_to_docx', () => {
  it('минутный лимит фильтрует agent_events по новым инструментам', async () => {
    const captured: { inCall?: { column?: string; values?: unknown } } = {};
    const countChain: Record<string, unknown> = {
      select: () => countChain,
      eq: () => countChain,
      in: (column: string, values: unknown) => {
        captured.inCall = { column, values };
        return countChain;
      },
      gte: async () => ({ count: 0, error: null }),
    };
    const supabase = {
      rpc: async () => ({ data: { success: true }, error: null }),
      from: () => countChain,
    };
    const execute = vi.fn(async () => ({ ok: true }));
    const tool = {
      name: 'generate_image',
      description: 'image',
      parameters: { type: 'object', properties: {} },
      governance: 'runtime' as const,
      quotaKind: 'board' as const,
      execute,
    };
    const res = await executeToolCall(tool as never, makeCtx(supabase) as never, {}, { round: 1 }, {
      logToolCall: async () => {},
    });
    expect(res.ok).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(captured.inCall?.column).toBe('tool');
    expect(captured.inCall?.values).toEqual(
      expect.arrayContaining([
        'create_pptx',
        'web_search',
        'generate_image',
        'convert_pdf_to_docx',
      ]),
    );
  });

  it('issues валидации попадают в meta лога инструмента', async () => {
    const logToolCall = vi.fn(async () => {});
    const tool = {
      name: 'create_pptx',
      description: 'pptx',
      parameters: { type: 'object', properties: {} },
      governance: 'runtime' as const,
      quotaKind: 'board' as const,
      execute: async () => ({
        ok: false,
        error: 'invalid_arguments',
        message: '$.slides[0].bullets: поле не используется',
        issues: [{ path: '$.slides[0].bullets', message: 'поле не используется' }],
      }),
    };
    const res = await executeToolCall(
      tool as never,
      makeCtx({ rpc: async () => ({ data: { success: true }, error: null }) }) as never,
      {},
      { round: 2 },
      { checkQuota: async () => null, checkRateLimit: async () => null, logToolCall },
    );
    expect(res).toMatchObject({ ok: false, error: 'invalid_arguments' });
    expect(logToolCall).toHaveBeenCalledWith(
      expect.anything(),
      'create_pptx',
      expect.objectContaining({
        ok: false,
        error: 'invalid_arguments',
        issues: '$.slides[0].bullets: поле не используется',
      }),
    );
  });

  it('convert_pdf_to_docx расходует board-квоту', async () => {
    const rpc = vi.fn(async () => ({
      data: { success: false, remaining: 0, max: 500, resets_at: '2026-12-30T00:00:00Z' },
      error: null,
    }));
    const execute = vi.fn(async () => ({ ok: true }));
    const tool = {
      name: 'convert_pdf_to_docx',
      description: 'pdf',
      parameters: { type: 'object', properties: {} },
      governance: 'runtime' as const,
      quotaKind: 'board' as const,
      execute,
    };
    const res = await executeToolCall(
      tool as never,
      makeCtx({ rpc }) as never,
      { attachment_id: 'a' },
      { round: 1 },
      { logToolCall: async () => {} },
    );
    expect(res).toMatchObject({ ok: false, error: 'quota_exceeded' });
    expect(rpc).toHaveBeenCalledWith('check_and_decrement_quota', {
      p_workspace_id: 'ws-1',
      p_agent_name: 'agent-1',
      p_cost: 1,
      p_kind: 'board',
    });
    expect(execute).not.toHaveBeenCalled();
  });
});
