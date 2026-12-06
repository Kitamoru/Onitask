'use server';

/**
 * /api/profile/status — пользовательский статус участника (profiles.status).
 *
 * Статус общий на все доски, поэтому пишется в profiles, а не в workers.
 * Авторизация — Telegram initData (как во всех остальных маршрутах), запись
 * только своего профиля: profileId берётся из authenticateRequest, а не из
 * тела запроса.
 *
 * GET  → { success: true, status }            (initData в заголовке x-init-data)
 * POST → { success: true, status }            тело: { init_data?, status }
 *        status: ключ из справочника или null (сбросить статус)
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { authenticateRequest, extractInitData } from '../../../../../lib/api-auth';
import { isUserStatusKey } from '../../../../lib/userStatuses';

async function authOrResponse(req: NextRequest) {
  const initData = await extractInitData(req);
  const auth = await authenticateRequest(initData);
  if (!auth.authenticated || !auth.profileId) {
    return {
      auth: null,
      response: NextResponse.json(
        { success: false, error: auth.error || 'unauthorized' },
        { status: auth.status || 401 },
      ),
    };
  }
  return { auth, response: null };
}

export async function GET(req: NextRequest) {
  try {
    const { auth, response } = await authOrResponse(req);
    if (response || !auth) return response!;

    const supabase = createServerClient();
    const { data, error } = await (supabase as any)
      .from('profiles')
      .select('status')
      .eq('id', auth.profileId)
      .maybeSingle();

    if (error) {
      console.error('profile/status: read error', error);
      return NextResponse.json({ success: false, error: 'database_error' }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ success: false, error: 'profile_not_found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, status: data.status ?? null });
  } catch (err) {
    console.error('profile/status: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    // extractInitData клонирует запрос, поэтому тело читаем ПОСЛЕ него.
    const { auth, response } = await authOrResponse(req);
    if (response || !auth) return response!;

    const body = (await req.json()) as { status?: unknown };
    const rawStatus = body.status;

    // Явный null — сброс. Отсутствие поля и любые посторонние значения — ошибка:
    // молча игнорировать мусор нельзя, иначе клиент решит, что статус сменился.
    if (rawStatus !== null && !isUserStatusKey(rawStatus)) {
      return NextResponse.json({ success: false, error: 'invalid_status' }, { status: 400 });
    }

    const supabase = createServerClient();
    const { data, error } = await (supabase as any)
      .from('profiles')
      .update({ status: rawStatus, status_updated_at: new Date().toISOString() })
      .eq('id', auth.profileId)
      .select('status')
      .maybeSingle();

    if (error) {
      console.error('profile/status: update error', error);
      return NextResponse.json({ success: false, error: 'update_failed' }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ success: false, error: 'profile_not_found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, status: data.status ?? null });
  } catch (err) {
    console.error('profile/status: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
