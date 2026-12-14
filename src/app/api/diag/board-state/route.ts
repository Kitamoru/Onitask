import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const MAX_LEN = 4000;

/**
 * ВРЕМЕННЫЙ диагностический эндпоинт (удалить после починки доски).
 *
 * Принимает снимок клиентского стора (активная доска, число задач, наличие
 * метрик) и пишет его в серверный лог: по нему видно, применился ли ответ
 * my-data в стор или был затёрт следующей загрузкой.
 */
export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    const raw = (await req.text()).slice(0, MAX_LEN);
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    body = { parse: 'error' };
  }
  console.log('[board-state]', JSON.stringify(body));
  return new NextResponse(null, { status: 204 });
}
