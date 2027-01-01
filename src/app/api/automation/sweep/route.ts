// src/app/api/automation/sweep/route.ts
// POST /api/automation/sweep — вызывает pg_cron (Bearer service_role).
// Забирает до 3 просроченных повторяющихся задач (RPC claim_due_recurring_tasks),
// запускает атомарный RPC run_recurring_task (задача + подзадачи + run;
// идемпотентно по occurrence_at) и обновляет next_run_at по IANA timezone.
// Ошибки: attempts++, retry на следующем тике; после 3 — disabled.

import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import {
  computeNextRunAt,
  validateScheduleTiming,
} from '@/lib/server/reporting/schedule';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const MAX_ATTEMPTS = 3;
const PERMANENT_ERRORS = ['template_not_found', 'creator_inactive', 'recurring_not_found'];

interface DueRecurringRow {
  id: string;
  workspace_id: string;
  template_id: string;
  name: string | null;
  frequency: string;
  day_of_week: number | null;
  day_of_month: number | null;
  time_of_day: string;
  timezone: string;
  enabled: boolean;
  attempts: number | null;
  next_run_at: string;
  last_status: string | null;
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

export async function POST(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ success: false, error: 'unauthorized' }, { status: 401 });
  }
  try {
    const supabase = createServerClient() as any;
    const { data: claimed, error: claimError } = await supabase.rpc('claim_due_recurring_tasks', {
      p_limit: 3,
    });
    if (claimError) {
      console.error('[Automation] sweep claim failed:', claimError.code ?? claimError.message ?? 'db_error');
      return NextResponse.json({ success: false, error: 'claim_failed' }, { status: 500 });
    }
    const rows = (claimed ?? []) as DueRecurringRow[];
    const results: Array<{ id: string; status: string; error?: string; task_id?: string }> = [];
    for (const row of rows) {
      results.push(await processRecurringTask(supabase, row));
    }
    return NextResponse.json({ success: true, processed: results.length, results });
  } catch (err) {
    console.error('[Automation] sweep error:', err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}

async function processRecurringTask(
  supabase: any,
  row: DueRecurringRow,
): Promise<{ id: string; status: string; error?: string; task_id?: string }> {
  const now = new Date();
  const attempts = (row.attempts ?? 0) + 1;

  const finish = async (
    update: Record<string, unknown>,
    status: string,
    errorMessage?: string,
    taskId?: string,
  ): Promise<{ id: string; status: string; error?: string; task_id?: string }> => {
    const { error } = await supabase
      .from('recurring_tasks')
      .update({ ...update, processing_started_at: null })
      .eq('id', row.id)
      .eq('workspace_id', row.workspace_id);
    if (error) {
      console.error('[Automation] sweep update failed:', error.code ?? error.message ?? 'db_error');
    }
    return {
      id: row.id,
      status,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(taskId ? { task_id: taskId } : {}),
    };
  };

  const timingResult = validateScheduleTiming({
    frequency: row.frequency,
    day_of_week: row.day_of_week,
    day_of_month: row.day_of_month,
    time_of_day: row.time_of_day,
    timezone: row.timezone,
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

  try {
    const { data: result, error } = await supabase.rpc('run_recurring_task', {
      p_recurring_id: row.id,
      p_occurrence_at: row.next_run_at,
    });
    if (error) {
      const message = String((error as { message?: unknown }).message ?? '');
      const permanent = PERMANENT_ERRORS.find((code) => message.includes(code));
      if (permanent) {
        return finish(
          {
            enabled: false,
            last_status: 'failed',
            last_error: permanent,
            last_run_at: now.toISOString(),
            attempts,
          },
          'failed',
          permanent,
        );
      }
      throw new Error(message || 'run_failed');
    }
    const payload = (result ?? {}) as Record<string, unknown>;
    if (payload.ok === true && payload.created === false && payload.reason === 'disabled') {
      return finish({ last_status: 'skipped', last_error: null }, 'skipped');
    }
    const created = payload.created === true;
    const taskId = typeof payload.task_id === 'string' ? payload.task_id : undefined;
    const nextRunAt = computeNextRunAt(timingResult.timing, now);
    return finish(
      {
        last_status: created ? 'created' : 'duplicate',
        last_error: null,
        last_run_at: now.toISOString(),
        next_run_at: nextRunAt,
        attempts: 0,
      },
      created ? 'created' : 'duplicate',
      undefined,
      taskId,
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
