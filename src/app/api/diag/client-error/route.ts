import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const MAX_LEN = 8000;

/**
 * ВРЕМЕННЫЙ перехват клиентских ошибок (удалить после починки).
 * Пишет сообщение и стек ошибки в серверный лог — иначе исключение на
 * клиенте видно только в консоли браузера, а в Telegram WebView её нет.
 */
export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    const raw = (await req.text()).slice(0, MAX_LEN);
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    body = { parse: 'error' };
  }
  console.log('[client-error]', JSON.stringify(body));
  return new NextResponse(null, { status: 204 });
}
