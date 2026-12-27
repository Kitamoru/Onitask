import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import { createServerClient } from '../../../../../lib/supabase';
import {
  isValidBoardPrefix,
  suggestAvailablePrefix,
} from '@/lib/boardPrefix';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

/**
 * GET /api/workspaces/slug-availability?slug=RAZR
 * Проверяет свободен ли 4-буквенный префикс (slug/task_prefix) и предлагает
 * альтернативу. Нужен для превью префикса в онбординге.
 */
export async function GET(request: NextRequest) {
  if (!TELEGRAM_BOT_TOKEN) {
    return NextResponse.json({ success: false, error: 'server_configuration_error' }, { status: 500 });
  }

  try {
    const url = new URL(request.url);
    const initData =
      request.headers.get('x-telegram-init-data') || url.searchParams.get('init_data') || '';
    if (!initData) {
      return NextResponse.json({ success: false, error: 'missing_init_data' }, { status: 400 });
    }
    const validation = await validateTelegramInitData(initData, TELEGRAM_BOT_TOKEN);
    if (!validation.valid || !validation.user) {
      return NextResponse.json(
        { success: false, error: validation.error || 'invalid_init_data' },
        { status: 401 }
      );
    }

    const slug = (url.searchParams.get('slug') || '').trim().toUpperCase();
    if (!isValidBoardPrefix(slug)) {
      return NextResponse.json({ success: false, error: 'invalid_slug' }, { status: 400 });
    }

    const supabase = createServerClient();
    const { data, error } = await supabase
      .from('workspaces')
      .select('slug, task_prefix');
    if (error) {
      console.error('slug-availability: query error', error);
      return NextResponse.json({ success: false, error: 'database_error' }, { status: 500 });
    }

    const taken = new Set<string>();
    for (const row of (data ?? []) as Array<{ slug?: string | null; task_prefix?: string | null }>) {
      if (row.slug) taken.add(row.slug.toUpperCase());
      if (row.task_prefix) taken.add(row.task_prefix.toUpperCase());
    }

    const available = !taken.has(slug);
    return NextResponse.json({
      success: true,
      available,
      suggestion: available ? null : suggestAvailablePrefix(slug, taken),
    });
  } catch (err) {
    console.error('slug-availability: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
