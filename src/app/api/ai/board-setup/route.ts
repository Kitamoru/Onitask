import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import {
  analyzeBoardSetup,
  BOARD_SETUP_MAX_CONTEXT_LENGTH,
} from '@/lib/ai/boardSetup';

export const maxDuration = 30;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

/**
 * POST /api/ai/board-setup
 * Черновик онбординга: саммари контекста доски + 4 предложения по настройкам.
 * Ничего не пишет в БД; при недоступности LLM возвращает fallback (200).
 */
export async function POST(request: NextRequest) {
  if (!TELEGRAM_BOT_TOKEN) {
    return NextResponse.json({ error: 'server_configuration_error' }, { status: 500 });
  }

  try {
    const body = (await request.json().catch(() => null)) as {
      init_data?: unknown;
      name?: unknown;
      context?: unknown;
    } | null;

    const initData = typeof body?.init_data === 'string' ? body.init_data : '';
    if (!initData) {
      return NextResponse.json({ error: 'Не авторизован' }, { status: 401 });
    }
    const validation = await validateTelegramInitData(initData, TELEGRAM_BOT_TOKEN);
    if (!validation.valid || !validation.user) {
      return NextResponse.json(
        { error: validation.error || 'Не авторизован' },
        { status: 401 }
      );
    }

    if (body?.context !== undefined && typeof body.context !== 'string') {
      return NextResponse.json({ error: 'context must be a string' }, { status: 400 });
    }
    const context = typeof body?.context === 'string' ? body.context.trim() : '';
    if (context.length > BOARD_SETUP_MAX_CONTEXT_LENGTH) {
      return NextResponse.json(
        { error: 'context_too_long', max_length: BOARD_SETUP_MAX_CONTEXT_LENGTH },
        { status: 400 }
      );
    }

    const result = await analyzeBoardSetup({
      name: typeof body?.name === 'string' ? body.name.trim().slice(0, 100) : null,
      context,
    });

    return NextResponse.json(result);
  } catch (err) {
    console.error('board-setup: unexpected error', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
