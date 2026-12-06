import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '../../../../lib/api-auth';
import { loadEventRoster } from '@/lib/bot/eventRoster';
import { toColleaguesView } from '@/lib/colleaguesView';

/**
 * GET /api/colleagues — кого бот понимает как коллег пользователя.
 *
 * ТОЛЬКО ЧТЕНИЕ: ни одной записи в БД, миграций нет.
 * Источник — loadEventRoster (объединение ВСЕХ досок пользователя), тот же,
 * что у парсера /event. /api/workspaces/colleagues для этого экрана не годится:
 * тот отдаёт только доски, где пользователь владелец, и список вышел бы уже,
 * чем у бота.
 *
 * initData принимается и в query (?init_data=), и в заголовке x-init-data.
 *
 * Response: { success: true, data: { people: [{ displayName, boards, calendarConnected }], boardsWithoutContext: string[] } }
 */
export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const initData =
      url.searchParams.get('init_data') || req.headers.get('x-init-data') || undefined;

    const auth = await authenticateRequest(initData);
    if (!auth.authenticated) {
      return NextResponse.json(
        { success: false, error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const roster = await loadEventRoster(auth.profileId!);

    return NextResponse.json({ success: true, data: toColleaguesView(roster) });
  } catch (err) {
    console.error('colleagues: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
