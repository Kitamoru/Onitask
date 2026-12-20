'use server';

/**
 * Отчёт о состоянии клиента при загрузке.
 *
 * Внутри Telegram WebView нет консоли, а логи Vercel видят только серверные
 * запросы — без этого endpoint мы не узнаем, что происходит у пользователя:
 * какая сборка у клиента, отрисовалось ли приложение, что сломалось.
 *
 * Отчёт присылает inline-скрипт из HTML (src/lib/reloadBootstrap.ts) — он
 * переживает деплой и работает даже тогда, когда приложение не запустилось.
 *
 * Ничего не пишет в БД и не хранит данные: только console.info в логи Vercel.
 */

import { NextRequest, NextResponse } from 'next/server';

const MAX_BODY_BYTES = 4096;

export async function POST(req: NextRequest) {
  const raw = await req.text();

  // Простая защита от мусора: только короткий JSON-отчёт.
  if (raw.length > MAX_BODY_BYTES || !raw.startsWith('{')) {
    return new NextResponse(null, { status: 413 });
  }

  console.info('[BOOT] client boot', raw);
  return new NextResponse(null, { status: 204 });
}
