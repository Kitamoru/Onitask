// src/app/api/reports/sweep/route.ts
// POST /api/reports/sweep — вызывает pg_cron (Bearer service_role).
// Забирает до 3 просроченных расписаний отчётов (RPC claim_due_report_schedules),
// считает отчёт на сервере и доставляет его в Telegram-чат (text или файл
// xlsx/pdf). Ошибки: attempts++, retry на следующем тике; после 3 — disabled.

import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import {
  maxTableLimitForDefinition,
  requiredMetricsForDefinition,
  validateReportDefinition,
} from '@/lib/server/reporting/definition';
import { loadBoardAnalytics } from '@/lib/server/reporting/loadBoardAnalytics';
import {
  buildReportDocument,
  buildReportFilePlan,
  renderReportChat,
} from '@/lib/server/reporting/renderReport';
import {
  computeNextRunAt,
  validateScheduleTiming,
} from '@/lib/server/reporting/schedule';
import { generateAssistantFile } from '@/lib/server/assistant/files';
import {
  sendAssistantTelegramDocument,
  sendAssistantTelegramText,
} from '@/lib/server/assistant/telegram';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const MAX_ATTEMPTS = 3;

interface DueScheduleRow {
  id: string;
  workspace_id: string;
  report_id: string;
  chat_id: number | string;
  message_thread_id: number | string | null;
  format: string;
  frequency: string;
  day_of_week: number | null;
  day_of_month: number | null;
  time_of_day: string;
  timezone: string;
  enabled: boolean;
  attempts: number | null;
  next_run_at: string;
}

function authorized(req: NextRequest): boolean {
  const expected = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!expected) return false;
  const header = req.headers.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function POST(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ success: false, error: 'unauthorized' }, { status: 401 });
  }
  try {
    const supabase = createServerClient() as any;
    const { data: claimed, error: claimError } = await supabase.rpc('claim_due_report_schedules', {
      p_limit: 3,
    });
    if (claimError) {
      console.error('[Reports] sweep claim failed:', claimError.code ?? claimError.message ?? 'db_error');
      return NextResponse.json({ success: false, error: 'claim_failed' }, { status: 500 });
    }
    const schedules = (claimed ?? []) as DueScheduleRow[];
    const results: Array<{ id: string; status: string; error?: string }> = [];
    for (const schedule of schedules) {
      results.push(await processSchedule(supabase, schedule));
    }
    return NextResponse.json({ success: true, processed: results.length, results });
  } catch (err) {
    console.error('[Reports] sweep error:', err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}

async function processSchedule(
  supabase: any,
  schedule: DueScheduleRow,
): Promise<{ id: string; status: string; error?: string }> {
  const now = new Date();
  const attempts = (schedule.attempts ?? 0) + 1;

  const finish = async (
    update: Record<string, unknown>,
    status: string,
    errorMessage?: string,
  ): Promise<{ id: string; status: string; error?: string }> => {
    const { error } = await supabase
      .from('report_schedules')
      .update({ ...update, processing_started_at: null })
      .eq('id', schedule.id)
      .eq('workspace_id', schedule.workspace_id);
    if (error) {
      console.error('[Reports] sweep update failed:', error.code ?? error.message ?? 'db_error');
    }
    return {
      id: schedule.id,
      status,
      ...(errorMessage ? { error: errorMessage } : {}),
    };
  };

  const timingResult = validateScheduleTiming({
    frequency: schedule.frequency,
    day_of_week: schedule.day_of_week,
    day_of_month: schedule.day_of_month,
    time_of_day: schedule.time_of_day,
    timezone: schedule.timezone,
  });
  if (!timingResult.ok) {
    return finish(
      {
        enabled: false,
        last_status: 'failed',
        last_error: 'invalid_schedule',
        last_run_at: now.toISOString(),
        attempts,
      },
      'failed',
      'invalid_schedule',
    );
  }
  if (schedule.format !== 'chat' && schedule.format !== 'xlsx' && schedule.format !== 'pdf') {
    return finish(
      {
        enabled: false,
        last_status: 'failed',
        last_error: 'invalid_format',
        last_run_at: now.toISOString(),
        attempts,
      },
      'failed',
      'invalid_format',
    );
  }

  try {
    const workspaceId = schedule.workspace_id;
    const { data: reportRow, error: reportError } = await supabase
      .from('report_definitions')
      .select('id, name, definition, is_archived')
      .eq('id', schedule.report_id)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (reportError) throw new Error('report_query_failed');
    if (!reportRow || reportRow.is_archived === true) {
      return finish(
        {
          enabled: false,
          last_status: 'failed',
          last_error: 'report_not_found',
          last_run_at: now.toISOString(),
          attempts,
        },
        'failed',
        'report_not_found',
      );
    }
    const definitionResult = validateReportDefinition(reportRow.definition);
    if (!definitionResult.ok) {
      return finish(
        {
          enabled: false,
          last_status: 'failed',
          last_error: 'invalid_report_definition',
          last_run_at: now.toISOString(),
          attempts,
        },
        'failed',
        'invalid_report_definition',
      );
    }
    const definition = definitionResult.definition;
    const metrics = requiredMetricsForDefinition(definition);
    const analytics = await loadBoardAnalytics({
      workspaceId,
      metrics,
      period: definition.period,
      compare: definition.compare ?? null,
      filters: definition.filters,
      group_by: null,
      limit: maxTableLimitForDefinition(definition),
      now,
      supabase,
    });
    const document = buildReportDocument({
      definition,
      analytics,
      title: String(reportRow.name || definition.title || 'Отчёт'),
      generatedAt: now.toISOString(),
    });
    const chatId = Number(schedule.chat_id);
    const messageThreadId = toNullableNumber(schedule.message_thread_id);
    if (!Number.isSafeInteger(chatId)) throw new Error('invalid_chat_id');

    const { data: chatRow, error: chatError } = await supabase
      .from('workspace_telegram_chats')
      .select('chat_id, is_active')
      .eq('workspace_id', workspaceId)
      .eq('chat_id', chatId)
      .maybeSingle();
    if (chatError) throw new Error('chat_query_failed');
    if (!chatRow || chatRow.is_active !== true) throw new Error('chat_inactive');

    if (schedule.format === 'chat') {
      const text = renderReportChat(document, 3500);
      await sendAssistantTelegramText({
        chatId,
        text,
        messageThreadId,
      });
    } else {
      const plan = buildReportFilePlan(schedule.format, document);
      const fileResult = await generateAssistantFile(plan.tool, plan.args);
      if (!fileResult.ok) throw new Error(fileResult.error || 'file_render_failed');
      await sendAssistantTelegramDocument({
        chatId,
        file: fileResult.file,
        messageThreadId,
        caption: document.title,
      });
    }

    const nextRunAt = computeNextRunAt(timingResult.timing, now);
    return finish(
      {
        // enabled не трогаем: если расписание отменили, пока шёл рендер,
        // не возвращаем его в очередь (claim выбирает только enabled=true).
        last_status: 'sent',
        last_error: null,
        last_run_at: now.toISOString(),
        next_run_at: nextRunAt,
        attempts: 0,
      },
      'sent',
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown_error';
    const update: Record<string, unknown> = {
      last_status: 'failed',
      last_error: message.slice(0, 500),
      last_run_at: now.toISOString(),
      attempts,
    };
    if (attempts >= MAX_ATTEMPTS) {
      update.enabled = false;
    } else {
      update.next_run_at = new Date(now.getTime() + 60_000).toISOString();
    }
    return finish(update, 'failed', message);
  }
}
