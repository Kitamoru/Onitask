import { describe, it, expect, vi } from 'vitest';
import { runAssistantToolLoop, parseToolArguments } from '../../src/lib/server/assistant/loop';
import type { AssistantProviderResult } from '../../src/lib/server/assistant/provider';

const toolDef = { name: 'search_docs', description: 'search', parameters: { type: 'object' } };

describe('assistant tool loop', () => {
  it('executes tool call, appends tool result and returns final answer', async () => {
    const calls: Array<{ messages: Array<Record<string, unknown>>; tools: unknown[] }> = [];
    const callProvider = vi.fn(async (input: { messages: Array<Record<string, unknown>>; tools: unknown[] }) => {
      calls.push({ messages: structuredClone(input.messages), tools: input.tools });
      if (calls.length === 1) {
        const r: AssistantProviderResult = {
          ok: true,
          content: '',
          toolCalls: [{ id: 'c1', name: 'search_docs', argumentsRaw: '{"query":"релиз"}' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          model: 'm',
        };
        return r;
      }
      const r: AssistantProviderResult = {
        ok: true,
        content: 'Ответ по данным: релиз в пятницу.',
        toolCalls: [],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        model: 'm',
      };
      return r;
    });
    const executeTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      expect(name).toBe('search_docs');
      expect(args).toEqual({ query: 'релиз' });
      return JSON.stringify({ ok: true, items: [{ snippet: 'релиз в пятницу' }] });
    });

    const res = await runAssistantToolLoop({
      messages: [{ role: 'user', content: 'когда релиз?' }],
      tools: [toolDef],
      deadlineAt: Date.now() + 10_000,
      callProvider,
      executeTool,
    });
    expect(res.ok).toBe(true);
    expect(res.answer).toBe('Ответ по данным: релиз в пятницу.');
    expect(res.toolNames).toEqual(['search_docs']);
    expect(res.usage).toEqual({ prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 });
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    const secondMessages = calls[1].messages;
    expect(secondMessages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))).toBe(true);
    expect(secondMessages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1')).toBe(true);
  });

  it('enforces max tool calls and asks final answer without tools', async () => {
    let n = 0;
    const callProvider = vi.fn(async (input: { tools: unknown[] }) => {
      n += 1;
      if (n <= 1) {
        return {
          ok: true as const,
          content: '',
          toolCalls: [
            { id: 'a', name: 'search_docs', argumentsRaw: '{"query":"1"}' },
            { id: 'b', name: 'search_docs', argumentsRaw: '{"query":"2"}' },
          ],
          usage: null,
          model: 'm',
        };
      }
      expect(input.tools).toEqual([]);
      return {
        ok: true as const,
        content: 'Итог',
        toolCalls: [],
        usage: null,
        model: 'm',
      };
    });
    const executeTool = vi.fn(async () => '{"ok":true}');
    const res = await runAssistantToolLoop({
      messages: [{ role: 'user', content: 'q' }],
      tools: [toolDef],
      deadlineAt: Date.now() + 10_000,
      maxToolCalls: 1,
      callProvider,
      executeTool,
    });
    expect(res.ok).toBe(true);
    expect(res.answer).toBe('Итог');
    expect(res.toolNames).toEqual(['search_docs']);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(callProvider).toHaveBeenCalledTimes(2);
  });

  it('handles invalid arguments without calling tool', async () => {
    let round = 0;
    const executeTool = vi.fn(async () => '{"ok":true}');
    const res = await runAssistantToolLoop({
      messages: [{ role: 'user', content: 'q' }],
      tools: [toolDef],
      deadlineAt: Date.now() + 10_000,
      callProvider: async () => {
        round += 1;
        if (round === 1) {
          return {
            ok: true as const,
            content: '',
            toolCalls: [{ id: 'x', name: 'search_docs', argumentsRaw: 'not-json' }],
            usage: null,
            model: 'm',
          };
        }
        return { ok: true as const, content: 'Готово', toolCalls: [], usage: null, model: 'm' };
      },
      executeTool,
    });
    expect(res.ok).toBe(true);
    expect(executeTool).not.toHaveBeenCalled();
    expect(res.toolNames).toEqual(['search_docs']);
  });

  it('fails on provider error and deadline timeout', async () => {
    const failed = await runAssistantToolLoop({
      messages: [],
      tools: [toolDef],
      deadlineAt: Date.now() + 10_000,
      callProvider: async () => ({ ok: false, code: 'provider_error', message: 'err' }),
      executeTool: async () => '',
    });
    expect(failed.ok).toBe(false);
    expect(failed.code).toBe('provider_error');

    let now = 0;
    const timedOut = await runAssistantToolLoop({
      messages: [],
      tools: [toolDef],
      deadlineAt: 1000,
      now: () => now,
      callProvider: async () => {
        now = 2000;
        return { ok: true, content: 'x', toolCalls: [], usage: null, model: 'm' };
      },
      executeTool: async () => '',
    });
    expect(timedOut.ok).toBe(true);
    // Проверка дедлайна до первого вызова: если now уже за дедлайном — timeout.
    const preTimedOut = await runAssistantToolLoop({
      messages: [],
      tools: [toolDef],
      deadlineAt: 10,
      now: () => 100,
      callProvider: async () => ({ ok: true, content: 'x', toolCalls: [], usage: null, model: 'm' }),
      executeTool: async () => '',
    });
    expect(preTimedOut.ok).toBe(false);
    expect(preTimedOut.code).toBe('timeout');
  });

  it('retries once on empty_response without tools and returns the answer', async () => {
    const calls: Array<{ tools: unknown[]; messages: Array<Record<string, unknown>> }> = [];
    const res = await runAssistantToolLoop({
      messages: [{ role: 'user', content: 'q' }],
      tools: [toolDef],
      deadlineAt: Date.now() + 10_000,
      callProvider: async (input) => {
        calls.push({ tools: input.tools, messages: structuredClone(input.messages) });
        if (calls.length === 1) {
          return { ok: false, code: 'empty_response', message: 'empty' };
        }
        return { ok: true, content: 'Ответ после повтора', toolCalls: [], usage: null, model: 'm' };
      },
      executeTool: async () => '',
    });
    expect(res.ok).toBe(true);
    expect(res.answer).toBe('Ответ после повтора');
    expect(calls).toHaveLength(2);
    expect(calls[1].tools).toEqual([]);
    expect(calls[1].messages.some((m) => m.role === 'system' && String(m.content).includes('без вызова инструментов'))).toBe(true);
  });

  it('parses tool arguments safely', () => {
    expect(parseToolArguments('{"a":1}')).toEqual({ a: 1 });
    expect(parseToolArguments('[1]')).toBeNull();
    expect(parseToolArguments('bad')).toBeNull();
  });
});
