// src/lib/server/assistant/settings.ts
// Доступ к настройкам ассистента, привязанным чатам, роли спросившего и лимитам.

import { createServerClient } from '../../../../lib/supabase';
import {
  ASSISTANT_DEFAULTS,
  isAssistantRoleAllowed,
  normalizeAssistantRole,
  type AssistantAccessMode,
  type AssistantAudience,
  type AssistantPolicy,
} from './policy';

export interface AssistantSettingsRow {
  workspace_id: string;
  connector_id: string;
  policy: AssistantPolicy;
  audience: AssistantAudience;
  access_mode: AssistantAccessMode;
  web_enabled: boolean;
  files_enabled: boolean;
  history_limit: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AssistantConnectorInfo {
  id: string;
  workspace_id: string;
  agent_name: string;
  kind: string;
  base_url: string;
  model: string | null;
  is_active: boolean;
  is_paused: boolean;
  revoked_at: string | null;
  limits: Record<string, unknown> | null;
}

export interface AssistantChatInfo {
  chat_id: number;
  title: string | null;
  is_active: boolean;
  linked_at: string;
  assistant_enabled: boolean;
}

export interface AssistantWorkerInfo {
  id: string;
  role: string;
  display_name: string;
}

function db(): any {
  return createServerClient() as any;
}

export async function getAssistantSettings(workspaceId: string): Promise<AssistantSettingsRow | null> {
  const { data, error } = await db()
    .from('workspace_assistant_settings')
    .select('*')
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (error) {
    console.error('[Assistant] settings load failed:', error.code ?? 'db_error');
    return null;
  }
  return (data as AssistantSettingsRow | null) ?? null;
}

export async function getAssistantConnector(connectorId: string): Promise<AssistantConnectorInfo | null> {
  const { data, error } = await db()
    .from('agent_connectors')
    .select('id, workspace_id, agent_name, kind, base_url, model, is_active, is_paused, revoked_at, limits')
    .eq('id', connectorId)
    .maybeSingle();
  if (error) {
    console.error('[Assistant] connector load failed:', error.code ?? 'db_error');
    return null;
  }
  return (data as AssistantConnectorInfo | null) ?? null;
}

export function isAssistantConnectorUsable(
  connector: AssistantConnectorInfo | null | undefined,
  workspaceId?: string,
): boolean {
  if (!connector) return false;
  if (workspaceId && connector.workspace_id !== workspaceId) return false;
  if (connector.revoked_at) return false;
  if (!connector.is_active || connector.is_paused) return false;
  if (connector.kind !== 'openai_chat') return false;
  if (!connector.base_url || !connector.model || !connector.model.trim()) return false;
  return true;
}

export async function getLinkedAssistantChats(workspaceId: string): Promise<AssistantChatInfo[]> {
  const { data, error } = await db()
    .from('workspace_telegram_chats')
    .select('chat_id, title, is_active, linked_at, assistant_enabled')
    .eq('workspace_id', workspaceId)
    .eq('is_active', true)
    .order('linked_at', { ascending: true });
  if (error) {
    console.error('[Assistant] chats load failed:', error.code ?? 'db_error');
    return [];
  }
  return (data ?? []) as AssistantChatInfo[];
}

export async function getLinkedAssistantChat(
  workspaceId: string,
  chatId: number,
): Promise<AssistantChatInfo | null> {
  const { data, error } = await db()
    .from('workspace_telegram_chats')
    .select('chat_id, title, is_active, linked_at, assistant_enabled')
    .eq('workspace_id', workspaceId)
    .eq('chat_id', chatId)
    .eq('is_active', true)
    .maybeSingle();
  if (error) return null;
  return (data as AssistantChatInfo | null) ?? null;
}

export interface ResolvedAssistantWorker {
  profileId: string;
  worker: AssistantWorkerInfo;
}

export async function resolveAssistantWorker(
  workspaceId: string,
  telegramUserId: number,
): Promise<ResolvedAssistantWorker | null> {
  const supabase = db();
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('id')
    .eq('telegram_id', telegramUserId)
    .maybeSingle();
  if (profileError || !profile?.id) return null;

  const { data: worker, error: workerError } = await supabase
    .from('workers')
    .select('id, role, display_name')
    .eq('workspace_id', workspaceId)
    .eq('source_id', profile.id)
    .eq('type', 'human')
    .eq('is_active', true)
    .limit(1);
  if (workerError) return null;
  const row = Array.isArray(worker) ? worker[0] : worker;
  if (!row?.id) return null;
  return {
    profileId: profile.id as string,
    worker: {
      id: row.id as string,
      role: String(row.role ?? ''),
      display_name: String(row.display_name ?? ''),
    },
  };
}

export function checkAssistantWorkerAllowed(
  worker: AssistantWorkerInfo | null,
  audience: AssistantAudience,
): boolean {
  const role = normalizeAssistantRole(worker?.role);
  return isAssistantRoleAllowed(role, audience);
}

export interface AssistantRateLimit {
  allowed: boolean;
  reason?: 'too_frequent' | 'hourly_limit';
}

export async function checkAssistantRateLimit(
  chatId: number,
  nowMs: number = Date.now(),
): Promise<AssistantRateLimit> {
  const sinceIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
  const { data, error } = await db()
    .from('assistant_questions')
    .select('created_at')
    .eq('chat_id', chatId)
    .gte('created_at', sinceIso)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) {
    // Fail-open по лимиту не хотим: при сбое БД лучше не отвечать (вопрос всё равно не запишется).
    return { allowed: true };
  }
  const rows = (data ?? []) as Array<{ created_at: string }>;
  if (rows.length >= ASSISTANT_DEFAULTS.maxPerHour) {
    return { allowed: false, reason: 'hourly_limit' };
  }
  const latest = rows[0]?.created_at ? Date.parse(rows[0].created_at) : 0;
  if (latest && nowMs - latest < ASSISTANT_DEFAULTS.minIntervalMs) {
    return { allowed: false, reason: 'too_frequent' };
  }
  return { allowed: true };
}

export async function hasAssistantQuestionForUpdate(updateId: number): Promise<boolean> {
  const { data } = await db()
    .from('assistant_questions')
    .select('id')
    .eq('telegram_update_id', updateId)
    .maybeSingle();
  return Boolean(data?.id);
}

export async function saveAssistantSettings(params: {
  workspaceId: string;
  connectorId: string;
  policy: AssistantPolicy;
  audience: AssistantAudience;
  accessMode: AssistantAccessMode;
  webEnabled: boolean;
  filesEnabled: boolean;
  historyLimit?: number;
  profileId: string | null;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const existing = await getAssistantSettings(params.workspaceId);
  const historyLimit = Math.max(
    1,
    Math.min(50, Math.floor(params.historyLimit ?? existing?.history_limit ?? ASSISTANT_DEFAULTS.historyLimit)),
  );
  const { error } = await db().from('workspace_assistant_settings').upsert(
    {
      workspace_id: params.workspaceId,
      connector_id: params.connectorId,
      policy: params.policy,
      audience: params.audience,
      access_mode: params.accessMode,
      web_enabled: params.webEnabled,
      files_enabled: params.filesEnabled,
      history_limit: historyLimit,
      created_by: params.profileId,
    },
    { onConflict: 'workspace_id' },
  );
  if (error) {
    console.error('[Assistant] save settings failed:', error.code ?? 'db_error');
    return { ok: false, error: 'database_error' };
  }
  return { ok: true };
}

export async function disableAssistantSettings(
  workspaceId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = db();
  const del = await supabase.from('workspace_assistant_settings').delete().eq('workspace_id', workspaceId);
  if (del.error) {
    console.error('[Assistant] disable settings failed:', del.error.code ?? 'db_error');
    return { ok: false, error: 'database_error' };
  }
  const upd = await supabase
    .from('workspace_telegram_chats')
    .update({ assistant_enabled: false })
    .eq('workspace_id', workspaceId);
  if (upd.error) {
    console.error('[Assistant] clear chat flags failed:', upd.error.code ?? 'db_error');
    return { ok: false, error: 'database_error' };
  }
  return { ok: true };
}

export async function setAssistantChatFlags(
  workspaceId: string,
  enabledChatIds: number[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = db();
  const reset = await supabase
    .from('workspace_telegram_chats')
    .update({ assistant_enabled: false })
    .eq('workspace_id', workspaceId);
  if (reset.error) {
    console.error('[Assistant] reset chat flags failed:', reset.error.code ?? 'db_error');
    return { ok: false, error: 'database_error' };
  }
  const ids = enabledChatIds.filter((id) => Number.isFinite(id));
  if (ids.length > 0) {
    const set = await supabase
      .from('workspace_telegram_chats')
      .update({ assistant_enabled: true })
      .eq('workspace_id', workspaceId)
      .in('chat_id', ids);
    if (set.error) {
      console.error('[Assistant] set chat flags failed:', set.error.code ?? 'db_error');
      return { ok: false, error: 'database_error' };
    }
  }
  return { ok: true };
}
