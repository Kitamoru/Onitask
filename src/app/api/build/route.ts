import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Текущая сборка на сервере.
 *
 * Клиент сравнивает её со сборкой, вшитой в его бандл: если они разошлись —
 * значит, вкладка работает на устаревшем бандле, чанги которого после деплоя
 * уже удалены (404 → «Failed to fetch dynamically imported module» →
 * «Application error»). Клиент перезагружается и берёт свежий бандл.
 */
export async function GET() {
  return NextResponse.json({
    build:
      process.env.VERCEL_GIT_COMMIT_SHA ||
      process.env.NEXT_PUBLIC_BUILD_SHA ||
      'local',
  });
}
