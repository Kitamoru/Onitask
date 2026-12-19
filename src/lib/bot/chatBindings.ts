// src/lib/bot/chatBindings.ts — привязка Telegram-чатов к workspace.
//
// До 2026-12-19 таблица public.workspace_telegram_chats была «мёртвой по
// записи»: читатели есть (workspaceResolver, taskHandler, bot-notify,
// sendMessageToChat), а писателя не было нигде. Из-за этого:
//
//   * `send_message_to_chat` (MCP) всегда отвечал forbidden;
//   * групповые чаты не резолвились в доску по привязке;
//   * broadcast-уведомлениям некуда было идти.
//
// Модуль добавляет writer. Правила:
//
//   * привязку создаёт ТОЛЬКО owner/admin доски (INV-10: linked_by —
//     «администратор, подключивший чат»);
//   * чат должен быть групповым: личные уведомления ходят через
//     profiles.telegram_id, реестр — про общие чаты;
//   * повторная привязка идемпотентна (upsert по UNIQUE(workspace_id, chat_id)).
//
// Схема таблицы (Production, 2026-12-19):
//   id uuid PK, workspace_id uuid → workspaces(id) ON DELETE CASCADE,
//   chat_id bigint NOT NULL, title text NULL, is_active bool NOT NULL default true,
//   notification_settings jsonb NOT NULL default {...}, linked_by uuid → profiles(id),
//   linked_at timestamptz NOT NULL default now(), UNIQUE(workspace_id, chat_id).
//
// ВНИМАНИЕ: колонка называется `chat_id` (bigint). `telegram_chat_id` есть
// только в telegram_message_queue.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../../types/supabase';

// Клиент создаётся ЛЕНИВО, при первом обращении.
//
// Почему не на уровне модуля: при next build Next.js выполняет «Collecting
// page data» — импортирует все route-модули в обычном Node-процессе. Модуль,
// создающий клиента на верхнем уровне, падает на сборке с «supabaseKey is
// required», если переменная окружения не попала в окружение сборки.
// Имя переменной тоже важно: у соседних модулей бота SUPABASE_SERVICE_ROLE_KEY
// (без NEXT_PUBLIC_) — такого в Vercel нет.
let client: SupabaseClient<Database> | null = null;

function db(): SupabaseClient<Database> {
  if (!client) {
    client = createClient<Database>(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return client;
}

/** Роли, которые могут привязывать и отвязывать чаты (совпадает с RLS). */
export const CHAT_ADMIN_ROLES = ['owner', 'admin'] as const;

export type AdminWorkspace = {
  id: string;
  slug: string;
  title?: string;
};

export type WorkspaceChat = {
  chat_id: number;
  title: string | null;
  is_active: boolean;
  linked_at: string;
};

/**
 * Доски, где пользователь — owner/admin. Это единственный источник права
 * на привязку чата: проверка идёт по workers.role, а не по «есть ли строка
 * в workers» (иначе привязать чат мог бы обычный участник).
 */
export async function getUserAdminWorkspaces(
  profileId: string
): Promise<AdminWorkspace[]> {
  const { data, error } = await db()
    .from('workers')
    .select('workspace_id, workspaces(slug, name)')
    .eq('source_id', profileId)
    .in('role', CHAT_ADMIN_ROLES as unknown as string[])
    .eq('is_active', true);

  if (error) {
    console.error('[chatBindings] admin workspaces query failed:', error);
    return [];
  }

  return (data ?? []).map((w: any) => ({
    id: w.workspace_id as string,
    slug: (w.workspaces?.slug as string) ?? '',
    title: (w.workspaces?.name as string) ?? undefined,
  }));
}

/** Есть ли у пользователя право администратора в конкретной доске. */
export async function isWorkspaceAdmin(
  profileId: string,
  workspaceId: string
): Promise<boolean> {
  const { data, error } = await db()
    .from('workers')
    .select('id')
    .eq('source_id', profileId)
    .eq('workspace_id', workspaceId)
    .in('role', CHAT_ADMIN_ROLES as unknown as string[])
    .eq('is_active', true)
    .maybeSingle();

  if (error) {
    console.error('[chatBindings] admin check failed:', error);
    return false;
  }
  return !!data;
}

/**
 * Привязать (или перепривязать) чат к доске. Идемпотентно: повторный вызов
 * перезаписывает title/linked_by и возвращает чат в активное состояние.
 */
export async function linkChatToWorkspace(params: {
  workspaceId: string;
  chatId: number;
  chatTitle?: string | null;
  linkedByProfileId: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { workspaceId, chatId, chatTitle, linkedByProfileId } = params;

  const { error } = await db().from('workspace_telegram_chats').upsert(
    {
      workspace_id: workspaceId,
      chat_id: chatId,
      title: chatTitle ?? null,
      is_active: true,
      linked_by: linkedByProfileId,
    },
    { onConflict: 'workspace_id,chat_id' }
  );

  if (error) {
    console.error('[chatBindings] link chat failed:', error);
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

/** Отвязать чат от доски (жёсткое удаление строки). */
export async function unlinkChatFromWorkspace(params: {
  workspaceId: string;
  chatId: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { workspaceId, chatId } = params;

  const { error } = await db()
    .from('workspace_telegram_chats')
    .delete()
    .eq('workspace_id', workspaceId)
    .eq('chat_id', chatId);

  if (error) {
    console.error('[chatBindings] unlink chat failed:', error);
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

/** Привязанные чаты доски (для настроек доски). */
export async function listWorkspaceChats(
  workspaceId: string
): Promise<WorkspaceChat[]> {
  const { data, error } = await db()
    .from('workspace_telegram_chats')
    .select('chat_id, title, is_active, linked_at')
    .eq('workspace_id', workspaceId)
    .order('linked_at', { ascending: true });

  if (error) {
    console.error('[chatBindings] list chats failed:', error);
    return [];
  }
  return (data ?? []) as WorkspaceChat[];
}

/** Название доски — для подтверждения привязки. */
export async function getWorkspaceTitle(workspaceId: string): Promise<string> {
  const { data, error } = await db()
    .from('workspaces')
    .select('name, slug')
    .eq('id', workspaceId)
    .maybeSingle();

  if (error) {
    console.error('[chatBindings] workspace title query failed:', error);
    return 'доска';
  }
  return (data?.name as string) || (data?.slug as string) || 'доска';
}
