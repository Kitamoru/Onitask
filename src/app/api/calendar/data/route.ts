'use server';

/**
 * POST /api/calendar/data — Calendar data operations (server-side, service role).
 *
 * Консолидированный endpoint для календаря. Использует Telegram initData для
 * аутентификации (как /api/workspaces/my-data) и service role для обхода RLS.
 *
 * Причина: клиентский supabase (anon key) блокируется RLS `profile_id = auth.uid()`,
 * т.к. в проекте нет Supabase Auth — только Telegram initData.
 *
 * Actions:
 *   get_events       → { init_data, profile_id, start_date?, end_date?, provider?, limit? }
 *   get_connections  → { init_data, profile_id }
 *   update_reminder  → { init_data, event_id, reminder_minutes }
 *   set_recurrence   → { init_data, event_id, option: 'none'|'daily'|'weekly'|'biweekly' }
 *   upsert_event     → { init_data, profile_id, event_data }
 *   delete_event     → { init_data, event_id }
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { authenticateRequest } from '../../../../../lib/api-auth';
import { deleteCalendarEvent } from '../../../../lib/bot/calendarEvents';
import { setEventRecurrenceOption, topUpProfileRecurrences } from '../../../../../lib/server/calendarRecurrence';
import { isRecurrenceOption } from '../../../../../lib/calendarRecurrence';
import type { Database } from '../../../../../types/supabase';

type CalendarEventRow = Database['public']['Tables']['calendar_events']['Row'];
type CalendarConnectionRow = Database['public']['Tables']['calendar_connections']['Row'];

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'invalid_json' }, { status: 400 });
  }

  const { init_data, action } = body as { init_data?: string; action?: string };

  // 1. Authenticate via Telegram initData
  const auth = await authenticateRequest(init_data);
  if (!auth.authenticated || !auth.profileId) {
    return NextResponse.json(
      { success: false, error: auth.error || 'unauthorized' },
      { status: auth.status || 401 }
    );
  }

  const supabase = createServerClient();

  try {
    switch (action) {
      case 'get_events': {
        const { profile_id, start_date, end_date, provider, limit = 1000 } = body as {
          profile_id?: string;
          start_date?: string;
          end_date?: string;
          provider?: string;
          limit?: number;
        };

        // Security: only allow fetching own profile's events
        const targetProfile = profile_id || auth.profileId;
        if (targetProfile !== auth.profileId) {
          return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
        }

        // 191: скользящий горизонт серий — догенерируем недостающие вхождения
        // (best-effort: ошибки не ломают выдачу календаря).
        await topUpProfileRecurrences(supabase as any, targetProfile);

        let query = supabase
          .from('calendar_events')
          .select('*')
          .eq('profile_id', targetProfile)
          .order('start_at', { ascending: true })
          .limit(limit);

        if (start_date && end_date) {
          query = query.or(`start_at.gte.${start_date},end_at.lte.${end_date}`);
        }

        if (provider) {
          query = query.eq('provider', provider);
        }

        const { data, error } = await query as { data: CalendarEventRow[] | null; error: unknown };
        if (error) {
          return NextResponse.json({ success: false, error: 'database_error', details: error }, { status: 500 });
        }

        // 191: вхождение не хранит правило у себя — подставляем правило мастера,
        // чтобы карточка показывала текущую частоту (daily/weekly/biweekly).
        const rows = data ?? [];
        const masterIds = Array.from(
          new Set(
            rows
              .map((row) => row.recurrence_master_id)
              .filter((id): id is string => Boolean(id)),
          ),
        );
        let enriched: Array<Record<string, unknown>> = rows as unknown as Array<Record<string, unknown>>;
        if (masterIds.length > 0) {
          const { data: masterRows } = await supabase
            .from('calendar_events')
            .select('id, recurrence_rule')
            .in('id', masterIds);
          const ruleByMaster = new Map<string, string | null>(
            ((masterRows ?? []) as Array<{ id: string; recurrence_rule: string | null }>).map((m) => [
              m.id,
              m.recurrence_rule,
            ]),
          );
          enriched = rows.map((row) => {
            if (!row.recurrence_master_id) return row as unknown as Record<string, unknown>;
            return {
              ...row,
              recurrence_rule: ruleByMaster.get(row.recurrence_master_id) ?? null,
            } as unknown as Record<string, unknown>;
          });
        }
        return NextResponse.json({ success: true, data: enriched });
      }

      case 'get_connections': {
        const { profile_id } = body as { profile_id?: string };
        const targetProfile = profile_id || auth.profileId;
        if (targetProfile !== auth.profileId) {
          return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
        }

        // Never `select('*')`: the row also carries oauth_tokens_b64 and
        // caldav_password_b64, and INV-17 keeps those inside the Edge Function.
        // PostgREST cannot compute a column inline (PGRST100 on
        // "(caldav_password_b64 IS NOT NULL) AS ..."), so the flag is derived
        // here on the server and the secret itself is dropped before the
        // response is built.
        const { data, error } = await supabase
          .from('calendar_connections')
          .select('id, profile_id, provider, provider_account_email, token_expires_at, is_active, connected_at, last_sync_at, caldav_password_b64, color_index')
          .eq('profile_id', targetProfile)
          .eq('is_active', true)
          .order('connected_at', { ascending: false }) as {
            data: CalendarConnectionRow[] | null;
            error: unknown;
          };

        if (error) {
          console.error('[Calendar] get_connections failed:', error);
          return NextResponse.json({ success: false, error: 'database_error', details: error }, { status: 500 });
        }

        const safe = (data ?? []).map((row) => ({
          id: row.id,
          profile_id: row.profile_id,
          provider: row.provider,
          provider_account_email: row.provider_account_email,
          color_index: row.color_index,
          token_expires_at: row.token_expires_at,
          is_active: row.is_active,
          connected_at: row.connected_at,
          last_sync_at: row.last_sync_at,
          has_caldav_password: row.caldav_password_b64 !== null && row.caldav_password_b64 !== undefined,
        }));

        return NextResponse.json({ success: true, data: safe });
      }

      case 'update_reminder': {
        const { event_id, reminder_minutes } = body as {
          event_id?: string;
          reminder_minutes?: number | null;
        };
        if (!event_id) {
          return NextResponse.json({ success: false, error: 'event_id_required' }, { status: 400 });
        }

        // Verify the event belongs to the authenticated profile
        const { data: event } = await supabase
          .from('calendar_events')
          .select('profile_id, recurrence_rule, recurrence_master_id')
          .eq('id', event_id)
          .maybeSingle();

        if (!event || event.profile_id !== auth.profileId) {
          return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
        }

        const masterId = event.recurrence_master_id || (event.recurrence_rule ? event_id : null);
        const { error } = await supabase
          .from('calendar_events')
          .update({ reminder_minutes_before: reminder_minutes ?? null })
          .eq('id', event_id);

        if (error) {
          return NextResponse.json({ success: false, error: 'database_error', details: error }, { status: 500 });
        }

        // 191: напоминание серии применяется ко всем её вхождениям и мастеру.
        if (masterId) {
          const { error: childrenError } = await supabase
            .from('calendar_events')
            .update({ reminder_minutes_before: reminder_minutes ?? null })
            .eq('recurrence_master_id', masterId);
          if (childrenError) {
            return NextResponse.json({ success: false, error: 'database_error', details: childrenError }, { status: 500 });
          }
          if (masterId !== event_id) {
            const { error: masterError } = await supabase
              .from('calendar_events')
              .update({ reminder_minutes_before: reminder_minutes ?? null })
              .eq('id', masterId);
            if (masterError) {
              return NextResponse.json({ success: false, error: 'database_error', details: masterError }, { status: 500 });
            }
          }
        }
        return NextResponse.json({ success: true });
      }

      case 'upsert_event': {
        const { profile_id, event_data } = body as {
          profile_id?: string;
          event_data?: Record<string, unknown>;
        };
        const targetProfile = profile_id || auth.profileId;
        if (targetProfile !== auth.profileId) {
          return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
        }
        if (!event_data) {
          return NextResponse.json({ success: false, error: 'event_data_required' }, { status: 400 });
        }

        // Build upsert payload with required fields
        const upsertPayload: Record<string, unknown> = {
          ...event_data,
          profile_id: targetProfile,
          updated_by: auth.profileId,
        };

        const { data, error } = await supabase
          .from('calendar_events')
          .upsert(upsertPayload as Database['public']['Tables']['calendar_events']['Insert'], {
            onConflict: 'profile_id,provider,remote_event_id',
            ignoreDuplicates: false,
          })
          .select()
          .single() as { data: CalendarEventRow | null; error: unknown };

        if (error) {
          return NextResponse.json({ success: false, error: 'database_error', details: error }, { status: 500 });
        }
        return NextResponse.json({ success: true, data });
      }

      case 'delete_event': {
        const { event_id } = body as { event_id?: string };
        if (!event_id) {
          return NextResponse.json({ success: false, error: 'event_id_required' }, { status: 400 });
        }

        const { data: event } = await supabase
          .from('calendar_events')
          .select('profile_id')
          .eq('id', event_id)
          .maybeSingle();

        if (!event || event.profile_id !== auth.profileId) {
          return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
        }

        // Удаление идёт через calendar-sync: он сначала убирает событие у
        // провайдера, затем стирает локальное зеркало. Прямой DELETE здесь
        // стирал бы только зеркало — событие осталось бы в Яндексе и
        // вернулось бы в приложение при следующем sync.
        const deleted = await deleteCalendarEvent({
          profileId: auth.profileId,
          eventId: event_id,
        });

        if (!deleted.ok) {
          return NextResponse.json(
            { success: false, error: 'provider_delete_failed', details: deleted.error },
            { status: 502 }
          );
        }
        return NextResponse.json({ success: true });
      }

      case 'set_recurrence': {
        const { event_id, option } = body as { event_id?: string; option?: unknown };
        if (!event_id || !isRecurrenceOption(option)) {
          return NextResponse.json({ success: false, error: 'invalid_params' }, { status: 400 });
        }

        const { data: event } = await supabase
          .from('calendar_events')
          .select('*')
          .eq('id', event_id)
          .maybeSingle();

        if (!event || event.profile_id !== auth.profileId) {
          return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
        }

        try {
          const result = await setEventRecurrenceOption(supabase as any, event as any, option);
          return NextResponse.json({ success: true, data: result });
        } catch (err) {
          console.error('[calendar/data] set_recurrence failed:', err);
          return NextResponse.json({ success: false, error: 'recurrence_failed' }, { status: 500 });
        }
      }

      default:
        return NextResponse.json({ success: false, error: 'unknown_action' }, { status: 400 });
    }
  } catch (err) {
    console.error('[calendar/data] unexpected error:', err);
    return NextResponse.json(
      { success: false, error: 'internal_error', message: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 }
    );
  }
}