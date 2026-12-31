'use server';

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../../../lib/supabase';
import { authenticateRequest, extractInitData } from '../../../../../../../lib/api-auth';
import { handoffEscalation } from '@/lib/server/escalationActions';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await authenticateRequest(await extractInitData(request));
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const { id: taskId } = await params;
    const body = await request.json().catch(() => null);
    const targetWorkerId = (body as { target_worker_id?: unknown } | null)?.target_worker_id;

    const supabase = createServerClient() as any;
    const res = await handoffEscalation({
      supabase,
      profileId: auth.profileId!,
      taskId,
      targetWorkerId: typeof targetWorkerId === 'string' ? targetWorkerId : null,
    });
    if (!res.ok) {
      return NextResponse.json({ error: res.message }, { status: res.status });
    }
    return NextResponse.json(res.data);
  } catch (err) {
    console.error('escalations/handoff: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Не удалось передать задачу' },
      { status: 500 },
    );
  }
}
