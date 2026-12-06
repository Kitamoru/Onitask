// src/lib/bot/eventInvitations.ts — приглашения на событие.
//
// Приглашение живёт отдельно от calendar_events: событие в календаре
// приглашённого появляется только после его согласия и только его собственными
// учётными данными. Создатель на чужие данные повлиять не может, поэтому
// «записать за него» — не операция, а просьба.
//
// Доступ — сервисным ключом, как и у остальных календарных модулей бота.

import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export type InvitationStatus = 'pending' | 'accepted' | 'declined';

export interface EventInvitation {
  id: string;
  sourceEventId: string;
  inviterProfileId: string;
  inviteeProfileId: string;
  status: InvitationStatus;
  copyEventId: string | null;
}

interface InvitationRow {
  id: string;
  source_event_id: string;
  inviter_profile_id: string;
  invitee_profile_id: string;
  status: InvitationStatus;
  copy_event_id: string | null;
}

function toInvitation(row: InvitationRow): EventInvitation {
  return {
    id: row.id,
    sourceEventId: row.source_event_id,
    inviterProfileId: row.inviter_profile_id,
    inviteeProfileId: row.invitee_profile_id,
    status: row.status,
    copyEventId: row.copy_event_id,
  };
}

/** Исходное событие создателя — из него берётся всё, что нужно для копии. */
export interface SourceEvent {
  id: string;
  title: string;
  description: string | null;
  start_at: string;
  end_at: string;
  reminder_minutes_before: number | null;
  participants: Array<{ name: string; telegram_id?: number; email?: string }>;
  telemost_link: string | null;
}

/**
 * Создаёт приглашение.
 *
 * Дубликат (тот же участник на то же событие) не считается ошибкой: возвращаем
 * id уже существующего приглашения. Статус при этом не трогаем — иначе
 * повторное создание события сбросило бы уже принятое приглашение в pending.
 */
export async function createInvitation(params: {
  sourceEventId: string;
  inviterProfileId: string;
  inviteeProfileId: string;
}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const { data, error } = await supabase
    .from('calendar_event_invitations')
    .insert({
      source_event_id: params.sourceEventId,
      inviter_profile_id: params.inviterProfileId,
      invitee_profile_id: params.inviteeProfileId,
    })
    .select('id')
    .single();

  if (!error && data) {
    return { ok: true, id: String((data as { id: string }).id) };
  }

  if (error?.code === '23505') {
    const existing = await supabase
      .from('calendar_event_invitations')
      .select('id')
      .eq('source_event_id', params.sourceEventId)
      .eq('invitee_profile_id', params.inviteeProfileId)
      .maybeSingle();

    if (existing.data) {
      return { ok: true, id: String((existing.data as { id: string }).id) };
    }
  }

  return { ok: false, error: error?.message ?? 'invitation_create_failed' };
}

/** Запоминает сообщение с кнопками, чтобы после ответа снять их. */
export async function saveInvitationMessage(params: {
  invitationId: string;
  chatId: number;
  messageId: number;
}): Promise<void> {
  const { error } = await supabase
    .from('calendar_event_invitations')
    .update({
      telegram_chat_id: params.chatId,
      telegram_message_id: params.messageId,
    })
    .eq('id', params.invitationId);

  if (error) {
    console.warn('[EventInvitations] save message failed:', error.message);
  }
}

export async function getInvitation(id: string): Promise<EventInvitation | null> {
  const { data, error } = await supabase
    .from('calendar_event_invitations')
    .select(
      'id, source_event_id, inviter_profile_id, invitee_profile_id, status, copy_event_id'
    )
    .eq('id', id)
    .maybeSingle();

  if (error || !data) return null;
  return toInvitation(data as InvitationRow);
}

/**
 * Атомарно забирает право на ответ: переводит pending → accepted|declined.
 *
 * Возвращает true только тому вызову, который действительно сменил статус.
 * Двойной тап по кнопке или повторная доставка callback_query второй раз
 * получат false — и второй копии события не будет.
 */
export async function claimInvitation(
  id: string,
  status: 'accepted' | 'declined'
): Promise<boolean> {
  const { data, error } = await supabase
    .from('calendar_event_invitations')
    .update({ status, responded_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'pending')
    .select('id');

  if (error) {
    console.error('[EventInvitations] claim failed:', error.message);
    return false;
  }
  return (data?.length ?? 0) > 0;
}

/**
 * Возвращает приглашение в pending после неудачной записи в календарь.
 *
 * Только если копии ещё нет: принятое приглашение с готовой копией откатывать
 * нельзя. Участник сможет нажать «Принять» ещё раз — например, после того
 * как починит пароль приложения.
 */
export async function releaseInvitation(id: string): Promise<void> {
  const { error } = await supabase
    .from('calendar_event_invitations')
    .update({ status: 'pending', responded_at: null })
    .eq('id', id)
    .eq('status', 'accepted')
    .is('copy_event_id', null);

  if (error) {
    console.error('[EventInvitations] release failed:', error.message);
  }
}

/** Привязывает созданную копию к приглашению. */
export async function attachInvitationCopy(params: {
  invitationId: string;
  copyEventId: string;
}): Promise<boolean> {
  const { error } = await supabase
    .from('calendar_event_invitations')
    .update({ copy_event_id: params.copyEventId })
    .eq('id', params.invitationId);

  if (error) {
    console.error('[EventInvitations] attach copy failed:', error.message);
    return false;
  }
  return true;
}

/** Исходное событие создателя. null — событие уже удалено. */
export async function getSourceEvent(eventId: string): Promise<SourceEvent | null> {
  const { data, error } = await supabase
    .from('calendar_events')
    .select(
      'id, title, description, start_at, end_at, reminder_minutes_before, participants, telemost_link'
    )
    .eq('id', eventId)
    .maybeSingle();

  if (error || !data) return null;

  const row = data as {
    id: string;
    title: string;
    description: string | null;
    start_at: string;
    end_at: string;
    reminder_minutes_before: number | null;
    participants: Array<{ name: string; telegram_id?: number; email?: string }> | null;
    telemost_link: string | null;
  };

  return {
    id: row.id,
    title: row.title,
    description: row.description,
    start_at: row.start_at,
    end_at: row.end_at,
    reminder_minutes_before: row.reminder_minutes_before,
    participants: row.participants ?? [],
    telemost_link: row.telemost_link,
  };
}

/** Telegram-id профиля — чтобы отбивка ушла создателю. */
export async function getProfileTelegramId(profileId: string): Promise<number | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('telegram_id')
    .eq('id', profileId)
    .maybeSingle();

  if (error || !data) return null;
  const telegramId = Number((data as { telegram_id: number }).telegram_id);
  return Number.isFinite(telegramId) ? telegramId : null;
}
