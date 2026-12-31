import { describe, it, expect, vi } from 'vitest';
import {
  extractProviderText,
  fetchAssistantCompletion,
  resolveAssistantReasoningEffort,
} from '../../src/lib/server/assistant/provider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('assistant provider', () => {
  it('calls /chat/completions with bearer secret and tools, parses content/usage', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(String(_url)).toBe('https://agent.example/api/chat/completions');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer top-secret');
      expect(body.model).toBe('model-1');
      expect(body.messages[0]).toEqual({ role: 'user', content: 'hi' });
      expect(body.tools[0].function.name).toBe('search_docs');
      expect(body.tool_choice).toBe('auto');
      return jsonResponse({
        model: 'model-1',
        choices: [{ message: { role: 'assistant', content: 'Ответ' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    });
    const res = await fetchAssistantCompletion({
      baseUrl: 'https://agent.example/api/',
      apiKey: 'top-secret',
      model: 'model-1',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'search_docs', description: 'search', parameters: { type: 'object' } }],
      timeoutMs: 5000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toBe('Ответ');
      expect(res.toolCalls).toEqual([]);
      expect(res.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
      expect(res.model).toBe('model-1');
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('parses tool_calls and fills missing ids', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { function: { name: 'search_docs', arguments: '{"query":"q"}' } },
                { id: 'dup', type: 'function', function: { name: 'get_doc', arguments: { document_id: 'd1' } } },
                { id: 'dup', type: 'function', function: { name: 'find_tasks', arguments: '{"query":"x"}' } },
              ],
            },
          },
        ],
      }),
    );
    const res = await fetchAssistantCompletion({
      baseUrl: 'https://agent.example',
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'q' }],
      tools: [],
      timeoutMs: 5000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toBe('');
      expect(res.toolCalls.map((c) => c.name)).toEqual(['search_docs', 'get_doc', 'find_tasks']);
      expect(res.toolCalls[0].id).toBeTruthy();
      expect(res.toolCalls[0].argumentsRaw).toBe('{"query":"q"}');
      expect(res.toolCalls[1].argumentsRaw).toBe('{"document_id":"d1"}');
      expect(new Set(res.toolCalls.map((c) => c.id)).size).toBe(3);
    }
  });

  it('returns safe failure codes without leaking error body or secret', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('invalid api key top-secret leaked', { status: 401 }),
    );
    const res = await fetchAssistantCompletion({
      baseUrl: 'https://agent.example',
      apiKey: 'top-secret',
      model: 'm',
      messages: [],
      tools: [],
      timeoutMs: 5000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('unauthorized');
      expect(res.message).not.toContain('top-secret');
      expect(res.message).not.toContain('leaked');
    }
  });

  it('blocks redirects and maps abort to timeout', async () => {
    const redirect = vi.fn(async () => new Response('', { status: 302, headers: { location: 'https://x' } }));
    const r1 = await fetchAssistantCompletion({
      baseUrl: 'https://agent.example',
      apiKey: 'k',
      model: 'm',
      messages: [],
      tools: [],
      timeoutMs: 5000,
      fetchImpl: redirect as unknown as typeof fetch,
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('redirect_blocked');

    const aborting = vi.fn(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    const r2 = await fetchAssistantCompletion({
      baseUrl: 'https://agent.example',
      apiKey: 'k',
      model: 'm',
      messages: [],
      tools: [],
      timeoutMs: 5000,
      fetchImpl: aborting as unknown as typeof fetch,
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('timeout');
  });

  it('resolves MiniMax reasoning effort (default low) and sends it', async () => {
    expect(resolveAssistantReasoningEffort({ model: 'MiniMax-M3.1-Flash' })).toBe('low');
    expect(resolveAssistantReasoningEffort({ model: 'MiniMax-M4', reasoningEffort: 'high' })).toBe('high');
    expect(resolveAssistantReasoningEffort({ model: 'MiniMax-M3.1-Flash', reasoningEffort: 'bogus' })).toBe('low');
    expect(resolveAssistantReasoningEffort({ model: 'gpt-4o-mini' })).toBeNull();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.reasoning_effort).toBe('low');
      expect(body.max_tokens).toBe(4000);
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    });
    const res = await fetchAssistantCompletion({
      baseUrl: 'https://agent.example',
      apiKey: 'k',
      model: 'MiniMax-M3.1-Flash',
      messages: [{ role: 'user', content: 'q' }],
      tools: [],
      timeoutMs: 5000,
      maxTokens: 4000,
      reasoningEffort: 'low',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
  });

  it('extracts text from content parts', () => {
    expect(extractProviderText('abc')).toBe('abc');
    expect(extractProviderText([{ type: 'text', text: 'a' }, 'b', { x: 1 }])).toBe('ab');
    expect(extractProviderText(null)).toBe('');
  });
});
