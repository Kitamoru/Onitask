// src/lib/server/assistant/provider.ts
// Вызов OpenAI-совместимого endpoint'а коннектора агента для ассистента.
// Секрет передаётся только в Authorization; тела ошибок наружу/в логи не тащим.

import type { ProviderToolDef } from './providerTypes';

export interface ProviderToolCall {
  id: string;
  name: string;
  argumentsRaw: string;
}

export interface ProviderUsage {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
}

export type AssistantProviderResult =
  | {
      ok: true;
      content: string;
      toolCalls: ProviderToolCall[];
      usage: ProviderUsage | null;
      model: string | null;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractProviderText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (isRecord(part) && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

function parseUsage(payload: Record<string, unknown>): ProviderUsage | null {
  const raw = isRecord(payload.usage) ? payload.usage : null;
  if (!raw) return null;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const usage: ProviderUsage = {
    prompt_tokens: num(raw.prompt_tokens),
    completion_tokens: num(raw.completion_tokens),
    total_tokens: num(raw.total_tokens),
  };
  if (usage.prompt_tokens === null && usage.completion_tokens === null && usage.total_tokens === null) {
    return null;
  }
  return usage;
}

export async function fetchAssistantCompletion(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: Array<Record<string, unknown>>;
  tools: ProviderToolDef[];
  timeoutMs: number;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
}): Promise<AssistantProviderResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, params.timeoutMs));
  const body: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    max_tokens: params.maxTokens ?? 1200,
  };
  if (params.tools.length > 0) {
    body.tools = params.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    body.tool_choice = 'auto';
  }

  try {
    const response = await fetchImpl(params.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + params.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
      body: JSON.stringify(body),
    });

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        code: 'redirect_blocked',
        message: 'Endpoint отвечает редиректом — укажите конечный адрес API.',
        status: response.status,
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        code: 'unauthorized',
        message: 'Провайдер отклонил ключ агента.',
        status: response.status,
      };
    }
    if (response.status === 429) {
      return {
        ok: false,
        code: 'rate_limited',
        message: 'Провайдер ограничил частоту запросов.',
        status: response.status,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        code: 'provider_error',
        message: 'Провайдер вернул ошибку (' + response.status + ').',
        status: response.status,
      };
    }

    const payload = await response.json().catch(() => null);
    if (!isRecord(payload)) {
      return { ok: false, code: 'bad_response', message: 'Ответ провайдера не JSON.' };
    }
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    const message = first && isRecord(first.message) ? first.message : null;
    if (!message) {
      return { ok: false, code: 'bad_response', message: 'Провайдер не вернул сообщение.' };
    }

    const content = extractProviderText(message.content);
    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const seenIds = new Set<string>();
    const toolCalls: ProviderToolCall[] = [];
    rawToolCalls.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      const fn = isRecord(entry.function) ? entry.function : null;
      const name = fn && typeof fn.name === 'string' ? fn.name.trim() : '';
      if (!name) return;
      const args =
        typeof fn?.arguments === 'string'
          ? fn.arguments
          : fn?.arguments === undefined
            ? '{}'
            : JSON.stringify(fn.arguments);
      let id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : '';
      if (!id || seenIds.has(id)) {
        id = 'call_' + (index + 1) + '_' + crypto.randomUUID().slice(0, 8);
      }
      seenIds.add(id);
      toolCalls.push({ id, name, argumentsRaw: args || '{}' });
    });

    if (!content.trim() && toolCalls.length === 0) {
      return { ok: false, code: 'empty_response', message: 'Провайдер вернул пустой ответ.' };
    }

    return {
      ok: true,
      content,
      toolCalls,
      usage: parseUsage(payload),
      model: typeof payload.model === 'string' ? payload.model : null,
    };
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    return isAbort
      ? { ok: false, code: 'timeout', message: 'Провайдер не ответил вовремя.' }
      : { ok: false, code: 'unreachable', message: 'Не удалось подключиться к провайдеру.' };
  } finally {
    clearTimeout(timer);
  }
}
