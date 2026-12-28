// ONIT-62: исполнитель инструментов — квоты, лимит, события, сводка аргументов.
import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_MAX_TOOL_CALLS_PER_MINUTE,
  executeToolCall,
  summarizeToolArgs,
} from '../../supabase/functions/agent-runtime/toolExecutor';

const makeCtx = (supabase: unknown = {}) => ({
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

const makeTool = (over: Record<string, unknown> = {}) => {
  const execute = vi.fn(async () => ({ ok: true, result: { done: true } }));
  return {
    execute,
    tool: {
      name: 'create_docx',
      description: 'docx',
      parameters: { type: 'object', properties: {} },
      governance: 'runtime' as const,
      quotaKind: 'board' as const,
      execute,
      ...over,
    },
  };
};

describe('executeToolCall', () => {
  it('проверяет квоту и не выполняет инструмент при отказе', async () => {
    const { tool, execute } = makeTool();
    const checkQuota = vi.fn(async () => ({
      ok: false,
      error: 'quota_exceeded',
      message: 'Квота исчерпана',
    }));
    const logToolCall = vi.fn(async () => {});
    const checkRateLimit = vi.fn(async () => null);

    const res = await executeToolCall(tool, makeCtx(), { filename: 'a.docx' }, { round: 1 }, {
      checkQuota,
      checkRateLimit,
      logToolCall,
    });

    expect(res).toMatchObject({ ok: false, error: 'quota_exceeded' });
    expect(checkQuota).toHaveBeenCalledWith(expect.anything(), 'board');
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(logToolCall).toHaveBeenCalledWith(
      expect.anything(),
      'create_docx',
      expect.objectContaining({ ok: false, error: 'quota_exceeded' }),
    );
  });

  it('проверяет минутный лимит и возвращает rate_limited', async () => {
    const { tool, execute } = makeTool();
    const checkRateLimit = vi.fn(async () => ({
      ok: false,
      error: 'rate_limited',
      message: 'Слишком часто',
    }));
    const res = await executeToolCall(tool, makeCtx(), {}, { round: 2 }, {
      checkQuota: async () => null,
      checkRateLimit,
      logToolCall: async () => {},
    });

    expect(res).toMatchObject({ ok: false, error: 'rate_limited' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('успешный вызов логирует сводку аргументов без содержимого файла', async () => {
    const { tool, execute } = makeTool();
    const logToolCall = vi.fn(async () => {});
    const res = await executeToolCall(
      tool,
      makeCtx(),
      { filename: 'report.docx', content_base64: 'SECRET_BYTES_123', sections: [1, 2] },
      { round: 3 },
      {
        checkQuota: async () => null,
        checkRateLimit: async () => null,
        logToolCall,
      },
    );

    expect(res.ok).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    const meta = (logToolCall.mock.calls[0] as unknown[])[2] as {
      ok: boolean;
      summary: string;
      round: number;
    };
    expect(meta.ok).toBe(true);
    expect(meta.round).toBe(3);
    expect(meta.summary).toContain('filename:report.docx');
    expect(meta.summary).toContain('content_base64:<16 симв.>');
    expect(meta.summary).not.toContain('SECRET_BYTES');
  });

  it('исключение инструмента превращается в tool_failed и не роняет цикл', async () => {
    const { tool } = makeTool();
    tool.execute.mockRejectedValueOnce(new Error('disk full'));
    const res = await executeToolCall(tool, makeCtx(), {}, { round: 1 }, {
      checkQuota: async () => null,
      checkRateLimit: async () => null,
      logToolCall: async () => {},
    });
    expect(res).toMatchObject({ ok: false, error: 'tool_failed', message: 'disk full' });
  });

  it('терминальный submit_result не исполняется через executor', async () => {
    const { tool } = makeTool({ name: 'submit_result', terminal: true, execute: undefined });
    const res = await executeToolCall(tool as never, makeCtx(), {}, { round: 1 }, {});
    expect(res.ok).toBe(false);
    expect(res.error).toBe('unsupported_tool');
  });

  it('дефолтные guard-ы ходят в Supabase: квота и минутный лимит', async () => {
    const rpc = vi.fn(async () => ({
      data: { success: false, remaining: 0, max: 100, resets_at: '2026-12-29T00:00:00Z' },
      error: null,
    }));
    const { tool, execute } = makeTool();
    const resQuota = await executeToolCall(tool, makeCtx({ rpc }), {}, { round: 1 }, {
      logToolCall: async () => {},
      checkRateLimit: async () => null,
    });
    expect(resQuota).toMatchObject({ ok: false, error: 'quota_exceeded' });
    expect(rpc).toHaveBeenCalledWith('check_and_decrement_quota', {
      p_workspace_id: 'ws-1',
      p_agent_name: 'agent-1',
      p_cost: 1,
      p_kind: 'board',
    });
    expect(execute).not.toHaveBeenCalled();

    const countChain = {
      select: () => countChain,
      eq: () => countChain,
      in: () => countChain,
      gte: async () => ({ count: DEFAULT_MAX_TOOL_CALLS_PER_MINUTE, error: null }),
    };
    const supabase = {
      rpc: async () => ({ data: { success: true, remaining: 50 }, error: null }),
      from: () => countChain,
    };
    const resRate = await executeToolCall(tool, makeCtx(supabase), {}, { round: 1 }, {
      logToolCall: async () => {},
    });
    expect(resRate).toMatchObject({ ok: false, error: 'rate_limited' });
  });

  it('summarizeToolArgs не раскрывает длинные base64/текст', () => {
    const summary = summarizeToolArgs({
      filename: 'a.pdf',
      content_text: 'очень длинный текст',
      title: 'Документ',
      sections: [1, 2, 3],
    });
    expect(summary).toContain('filename:a.pdf');
    expect(summary).toContain('title:Документ');
    expect(summary).toContain('sections:[3]');
    expect(summary).toContain('content_text:<19 симв.>');
    expect(summary).not.toContain('очень длинный');
  });
});
