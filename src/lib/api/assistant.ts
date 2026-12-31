/**
 * Assistant settings API client (вкладка «Ассистент» в AgentSheet).
 * Тот же паттерн, что в src/lib/api/agents.ts: initData в x-init-data.
 */
import { getCurrentInitData } from '@/lib/telegramInitData';

export type AssistantPolicy = 'kb_only' | 'kb_and_board';
export type AssistantAudience = 'members' | 'admins';
export type AssistantAccessMode = 'read_only' | 'edit' | 'edit_delete';

export interface AssistantSettings {
  workspace_id: string;
  connector_id: string;
  policy: AssistantPolicy;
  audience: AssistantAudience;
  access_mode: AssistantAccessMode;
  web_enabled: boolean;
  files_enabled: boolean;
  history_limit: number;
  updated_at: string;
}

export interface AssistantChat {
  chat_id: number;
  title: string | null;
  is_active: boolean;
  linked_at: string;
  assistant_enabled: boolean;
}

export interface AssistantActiveConnector {
  id: string;
  agent_name: string;
  kind: string;
  model: string | null;
  is_active: boolean;
  is_paused: boolean;
  revoked_at: string | null;
  usable: boolean;
}

export interface AssistantSettingsData {
  settings: AssistantSettings | null;
  active_connector: AssistantActiveConnector | null;
  chats: AssistantChat[];
}

export interface AssistantApiResult<T> {
  data: T | null;
  error: string | null;
  message: string | null;
}

async function request<T>(
  url: string,
  init: { method: string; body?: unknown },
): Promise<AssistantApiResult<T>> {
  const initData = getCurrentInitData();
  if (!initData) {
    return { data: null, error: 'unauthorized', message: 'Нет данных Telegram — откройте из бота.' };
  }
  try {
    const res = await fetch(url, {
      method: init.method,
      headers: {
        'Content-Type': 'application/json',
        'x-init-data': initData,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const payload = (await res.json().catch(() => null)) as
      | { success?: boolean; data?: T; error?: string; message?: string }
      | null;
    if (!res.ok || !payload?.success) {
      return {
        data: null,
        error: payload?.error ?? 'http_' + res.status,
        message: payload?.message ?? null,
      };
    }
    return { data: (payload.data ?? null) as T, error: null, message: null };
  } catch {
    return { data: null, error: 'network_error', message: 'Не удалось связаться с сервером.' };
  }
}

export async function getAssistantSettings(
  workspaceId: string,
): Promise<AssistantApiResult<AssistantSettingsData>> {
  return request<AssistantSettingsData>(
    '/api/assistant/settings?workspace_id=' + encodeURIComponent(workspaceId),
    { method: 'GET' },
  );
}

export async function saveAssistantSettings(params: {
  workspaceId: string;
  connectorId: string;
  enabled: boolean;
  policy: AssistantPolicy;
  audience: AssistantAudience;
  accessMode: AssistantAccessMode;
  webEnabled: boolean;
  filesEnabled: boolean;
  chatIds: number[];
}): Promise<AssistantApiResult<AssistantSettingsData>> {
  return request<AssistantSettingsData>('/api/assistant/settings', {
    method: 'POST',
    body: {
      workspace_id: params.workspaceId,
      connector_id: params.connectorId,
      enabled: params.enabled,
      policy: params.policy,
      audience: params.audience,
      access_mode: params.accessMode,
      web_enabled: params.webEnabled,
      files_enabled: params.filesEnabled,
      chat_ids: params.chatIds,
    },
  });
}
