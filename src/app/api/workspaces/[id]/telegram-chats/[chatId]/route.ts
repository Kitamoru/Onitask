import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import { createServerClient } from '../../../../../../../lib/supabase';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

/**
 * DELETE /api/workspaces/[id]/telegram-chats/[chatId] — отвязать Telegram-чат
 * от доски (крестик в разделе «Привязанные чаты» настроек доски).
 *
 * Права: только owner/admin доски — так же, как в RLS-политиках
 * workspace_telegram_chats_delete. Проверка членства в workers (как в
 * остальных ручках настроек) НЕ достаточна: обычный участник доски отвязать
 * чат не должен.
 *
 * Отвязка — жёсткое удаление строки, а не is_active=false: чат больше не
 * принадлежит доске, и повторная привязка должна быть возможна.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; chatId: string }> }
) {
  if (!TELEGRAM_BOT_TOKEN) {
    return NextResponse.json({ success: false, error: 'server_configuration_error' }, { status: 500 });
  }

  try {
    const { id: workspaceId, chatId: rawChatId } = await params;
    const chatId = Number(rawChatId);
    if (!Number.isFinite(chatId) || chatId <= 0) {
      return NextResponse.json({ success: false, error: 'invalid_chat_id' }, { status: 400 });
    }

    const initData = req.headers.get('x-telegram-init-data') || '';
    if (!initData) {
      return NextResponse.json({ success: false, error: 'missing_init_data' }, { status: 400 });
    }

    const validation = await validateTelegramInitData(initData, TELEGRAM_BOT_TOKEN);
    if (!validation.valid || !validation.user) {
      return NextResponse.json({ success: false, error: validation.error || 'invalid_init_data' }, { status: 401 });
    }

    const supabase = createServerClient();

    const { data: profileData } = await supabase
      .from('profiles')
      .select('id')
      .eq('telegram_id', Number(validation.user.id))
      .maybeSingle();

    if (!profileData) {
      return NextResponse.json({ success: false, error: 'profile_not_found' }, { status: 404 });
    }

    // Право отвязки — owner/admin доски (совпадает с RLS).
    const { data: workerData, error: workerError } = await supabase
      .from('workers')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('source_id', profileData.id)
      .in('role', ['owner', 'admin'])
      .eq('is_active', true)
      .maybeSingle();

    if (workerError || !workerData) {
      return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
    }

    const { error: deleteError } = await supabase
      .from('workspace_telegram_chats')
      .delete()
      .eq('workspace_id', workspaceId)
      .eq('chat_id', chatId);

    if (deleteError) {
      console.error('telegram-chats: delete error', deleteError);
      return NextResponse.json({ success: false, error: 'delete_failed' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('telegram-chats: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
