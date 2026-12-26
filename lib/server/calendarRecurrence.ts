/**
 * calendarRecurrence (server) — выбор частоты серии, включение/выключение и
 * догенерация вхождений в БД. Используется /api/calendar/data (actions
 * get_events, set_recurrence, update_reminder).
 */
import {
  buildRecurringOccurrences,
  occurrenceRemoteEventId,
  recurrenceHorizonEnd,
  recurrenceRuleForOption,
  type RecurrenceOption,
  type RecurrenceRuleOption,
} from '../calendarRecurrence';

type AnySupabase = { from: (table: string) => any };

export interface RecurrenceEventRow {
  id: string;
  profile_id: string | null;
  provider: string;
  remote_event_id: string;
  connection_id: string | null;
  title: string;
  description: string | null;
  start_at: string;
  end_at: string;
  is_all_day: boolean;
  reminder_minutes_before: number | null;
  telemost_link?: string | null;
  participants?: unknown;
  source_event_id?: string | null;
  recurrence_rule?: string | null;
  recurrence_until?: string | null;
  recurrence_master_id?: string | null;
}

const TOPUP_BUFFER_MS = 24 * 60 * 60 * 1000;

/**
 * Догенерирует недостающие вхождения мастера до горизонта ~1 год и обновляет
 * recurrence_until. Идемпотентно: уже существующие start_at пропускаются.
 */
export async function generateOccurrencesForMaster(
  supabase: AnySupabase,
  master: RecurrenceEventRow,
  now: Date = new Date(),
): Promise<{ inserted: number; until: string }> {
  const horizonEnd = recurrenceHorizonEnd(master.start_at, now);
  const occurrences = buildRecurringOccurrences({
    startAt: master.start_at,
    endAt: master.end_at,
    rule: master.recurrence_rule,
    horizonEnd,
    notBefore: now,
  });

  const { data: existingRows, error: existingError } = await supabase
    .from('calendar_events')
    .select('start_at')
    .eq('recurrence_master_id', master.id);
  if (existingError) {
    throw new Error(`recurrence_existing_failed: ${existingError.message ?? existingError}`);
  }
  const existing = new Set(
    ((existingRows ?? []) as Array<{ start_at: string }>).map((row) =>
      new Date(row.start_at).toISOString(),
    ),
  );

  const rows = occurrences
    .filter((occurrence) => !existing.has(occurrence.startIso))
    .map((occurrence) => ({
      profile_id: master.profile_id,
      provider: master.provider,
      remote_event_id: occurrenceRemoteEventId(master.id, occurrence.startIso),
      title: master.title,
      description: master.description,
      start_at: occurrence.startIso,
      end_at: occurrence.endIso,
      is_all_day: master.is_all_day,
      connection_id: master.connection_id,
      reminder_minutes_before: master.reminder_minutes_before,
      telemost_link: master.telemost_link ?? null,
      participants: master.participants ?? null,
      source_event_id: master.source_event_id ?? null,
      recurrence_master_id: master.id,
    }));

  if (rows.length > 0) {
    const { error: insertError } = await supabase.from('calendar_events').insert(rows);
    if (insertError) {
      throw new Error(`recurrence_insert_failed: ${insertError.message ?? insertError}`);
    }
  }

  const storedUntilMs = master.recurrence_until ? Date.parse(master.recurrence_until) : NaN;
  let until = master.recurrence_until ?? horizonEnd.toISOString();
  if (!Number.isFinite(storedUntilMs) || storedUntilMs < horizonEnd.getTime() - TOPUP_BUFFER_MS) {
    until = horizonEnd.toISOString();
    const { error: untilError } = await supabase
      .from('calendar_events')
      .update({ recurrence_until: until })
      .eq('id', master.id);
    if (untilError) {
      throw new Error(`recurrence_until_update_failed: ${untilError.message ?? untilError}`);
    }
  }

  return { inserted: rows.length, until };
}

/**
 * Выключить серию:
 *  · на мастере — удалить все вхождения, снять правило;
 *  · на вхождении — оставить только это вхождение (отвязать от серии),
 *    остальные вхождения удалить, правило мастера снять.
 */
export async function disableEventRecurrence(
  supabase: AnySupabase,
  event: RecurrenceEventRow,
): Promise<{ kept_event_id: string | null; master_id: string | null }> {
  const masterId = event.recurrence_master_id ?? (event.recurrence_rule ? event.id : null);
  if (!masterId) return { kept_event_id: null, master_id: null };

  if (event.recurrence_master_id) {
    const { error: deleteError } = await supabase
      .from('calendar_events')
      .delete()
      .eq('recurrence_master_id', masterId)
      .neq('id', event.id);
    if (deleteError) {
      throw new Error(`recurrence_delete_failed: ${deleteError.message ?? deleteError}`);
    }
    const { error: detachError } = await supabase
      .from('calendar_events')
      .update({ recurrence_master_id: null })
      .eq('id', event.id);
    if (detachError) {
      throw new Error(`recurrence_detach_failed: ${detachError.message ?? detachError}`);
    }
    const { error: clearError } = await supabase
      .from('calendar_events')
      .update({ recurrence_rule: null, recurrence_until: null })
      .eq('id', masterId);
    if (clearError) {
      throw new Error(`recurrence_clear_failed: ${clearError.message ?? clearError}`);
    }
    return { kept_event_id: event.id, master_id: masterId };
  }

  const { error: deleteError } = await supabase
    .from('calendar_events')
    .delete()
    .eq('recurrence_master_id', masterId);
  if (deleteError) {
    throw new Error(`recurrence_delete_failed: ${deleteError.message ?? deleteError}`);
  }
  const { error: clearError } = await supabase
    .from('calendar_events')
    .update({ recurrence_rule: null, recurrence_until: null })
    .eq('id', masterId);
  if (clearError) {
    throw new Error(`recurrence_clear_failed: ${clearError.message ?? clearError}`);
  }
  return { kept_event_id: masterId, master_id: masterId };
}

export interface SetRecurrenceResult {
  option: RecurrenceOption;
  master: RecurrenceEventRow | null;
  kept_event_id: string | null;
  master_id: string | null;
}

function ruleForOption(option: RecurrenceRuleOption): string {
  return recurrenceRuleForOption(option);
}

/**
 * Установить вариант повторения для события/серии:
 *   none      → disableEventRecurrence;
 *   daily/weekly/biweekly → сменить правило мастера (если отличается),
 *                удалить старые БУДУЩИЕ вхождения и догенерировать новые
 *                на год вперёд. Прошлые вхождения остаются историей.
 */
export async function setEventRecurrenceOption(
  supabase: AnySupabase,
  event: RecurrenceEventRow,
  option: RecurrenceOption,
  now: Date = new Date(),
): Promise<SetRecurrenceResult> {
  if (option === 'none') {
    const disabled = await disableEventRecurrence(supabase, event);
    return {
      option: 'none',
      master: null,
      kept_event_id: disabled.kept_event_id,
      master_id: disabled.master_id,
    };
  }

  const rule = ruleForOption(option);
  let master: RecurrenceEventRow = event;
  if (event.recurrence_master_id) {
    const { data: masterRow, error: masterError } = await supabase
      .from('calendar_events')
      .select('*')
      .eq('id', event.recurrence_master_id)
      .maybeSingle();
    if (masterError) {
      throw new Error(`recurrence_master_fetch_failed: ${masterError.message ?? masterError}`);
    }
    if (!masterRow) throw new Error('recurrence_master_not_found');
    master = masterRow as RecurrenceEventRow;
  }

  if (master.recurrence_rule !== rule) {
    const horizonEnd = recurrenceHorizonEnd(master.start_at, now);
    const { error: deleteError } = await supabase
      .from('calendar_events')
      .delete()
      .eq('recurrence_master_id', master.id)
      .gt('start_at', now.toISOString());
    if (deleteError) {
      throw new Error(`recurrence_delete_failed: ${deleteError.message ?? deleteError}`);
    }

    const { data: updated, error: updateError } = await supabase
      .from('calendar_events')
      .update({ recurrence_rule: rule, recurrence_until: horizonEnd.toISOString() })
      .eq('id', master.id)
      .select('*')
      .single();
    if (updateError || !updated) {
      throw new Error(`recurrence_enable_failed: ${updateError?.message ?? 'no_row'}`);
    }
    master = updated as RecurrenceEventRow;
  }

  await generateOccurrencesForMaster(supabase, master, now);
  return {
    option,
    master,
    kept_event_id: null,
    master_id: master.id,
  };
}

/** Best-effort догенерация горизонта для всех активных серий профиля. */
export async function topUpProfileRecurrences(
  supabase: AnySupabase,
  profileId: string,
  now: Date = new Date(),
): Promise<void> {
  const { data: masters, error } = await supabase
    .from('calendar_events')
    .select('*')
    .eq('profile_id', profileId)
    .not('recurrence_rule', 'is', null);
  if (error) return;

  for (const master of (masters ?? []) as RecurrenceEventRow[]) {
    try {
      const horizonEnd = recurrenceHorizonEnd(master.start_at, now);
      const storedUntilMs = master.recurrence_until ? Date.parse(master.recurrence_until) : NaN;
      if (!Number.isFinite(storedUntilMs) || storedUntilMs < horizonEnd.getTime() - TOPUP_BUFFER_MS) {
        await generateOccurrencesForMaster(supabase, master, now);
      }
    } catch (err) {
      console.error('[calendar] recurrence top-up failed', master.id, err);
    }
  }
}
