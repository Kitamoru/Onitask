import { NextResponse } from 'next/server';

import { STALE_CHUNK_RELOAD_SCRIPT } from '@/lib/staleChunkScript';

export const dynamic = 'force-dynamic';

/**
 * Ответ на запрос чанка, которого больше нет (его удалил деплой).
 *
 * Такой запрос делает документ, открытый ДО деплоя: его чанки удалены, и
 * приложение падает («Failed to fetch dynamically imported module» →
 * чёрный экран). Вместо 404 отдаём маленький скрипт: он перезагружает
 * страницу по свежему адресу, и документ заменяется свежим.
 *
 * Подробности и обоснование — в src/lib/staleChunkScript.ts.
 */
export async function GET() {
  return new NextResponse(STALE_CHUNK_RELOAD_SCRIPT, {
    status: 200,
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      // Скрипт нельзя кэшировать: он привязан к текущему состоянию страницы.
      'cache-control': 'no-store, must-revalidate',
    },
  });
}
