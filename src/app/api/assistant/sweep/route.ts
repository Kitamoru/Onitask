// src/app/api/assistant/sweep/route.ts
// POST /api/assistant/sweep — вызывает pg_cron (Bearer service_role).
// Возвращает зависшие processing в pending, чистит старые треды и обрабатывает
// один pending-вопрос (страховка на случай, если after() в webhook не отработал).

import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { findNextPendingAssistantQuestionId } from '@/lib/server/assistant/store';
import { processAssistantQuestion } from '@/lib/server/assistant/worker';
import { expirePendingDeletions } from '@/lib/server/assistant/deletions';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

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
    const { data: sweep, error: sweepError } = await supabase.rpc('sweep_assistant_questions');
    if (sweepError) {
      console.error('[Assistant] sweep rpc failed:', sweepError.code ?? sweepError.message ?? 'db_error');
    }
    await expirePendingDeletions();
    const nextId = await findNextPendingAssistantQuestionId();
    let processed: { id: string; result: string } | null = null;
    if (nextId) {
      const result = await processAssistantQuestion(nextId);
      processed = { id: nextId, result };
    }
    return NextResponse.json({
      success: true,
      data: { sweep: sweep ?? null, processed },
    });
  } catch (err) {
    console.error('[Assistant] sweep error:', err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
