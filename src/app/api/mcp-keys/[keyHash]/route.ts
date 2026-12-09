import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabase';
import { validateTelegramInitData } from '../../../../../src/lib/telegram/validate';

/**
 * Authenticate via Telegram initData and return profileId + workspace IDs.
 */
async function authenticateAndGetWorkspaces(initData: string): Promise<{
  profileId: string;
  workspaceIds: string[];
  error?: NextResponse;
}> {
  const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
  if (!TELEGRAM_BOT_TOKEN) {
    return { profileId: '', workspaceIds: [], error: NextResponse.json(
      { success: false, error: 'server_configuration_error' },
      { status: 500 },
    )};
  }

  const validation = validateTelegramInitData(initData, TELEGRAM_BOT_TOKEN);
  if (!validation.valid || !validation.user) {
    return { profileId: '', workspaceIds: [], error: NextResponse.json(
      { success: false, error: validation.error || 'invalid_init_data' },
      { status: 401 },
    )};
  }

  const supabase = createServerClient();

  // Find profile by telegram_id
  const { data: profileData } = await supabase
    .from('profiles')
    .select('id')
    .eq('telegram_id', Number(validation.user.id))
    .maybeSingle();

  if (!profileData) {
    return { profileId: '', workspaceIds: [], error: NextResponse.json(
      { success: false, error: 'profile_not_found' },
      { status: 404 },
    )};
  }

  const profileId = profileData.id as string;

  // Get all workspaces the user has access to via workers table
  const { data: workers } = await supabase
    .from('workers')
    .select('workspace_id')
    .eq('source_id', profileId)
    .eq('is_active', true);

  const workspaceIds = workers?.map((w: { workspace_id: string }) => w.workspace_id).filter(Boolean) ?? [];

  return { profileId, workspaceIds };
}

// ============================================================================
// DELETE /api/mcp-keys/[keyHash] — Hard delete an MCP key by its hash.
//
// Раньше здесь был soft revoke (`revoked_at = now()`): строка оставалась в БД
// «для истории agent_events». Оправдания этому в схеме нет — на
// `mcp_agent_keys` нет ни одного FK, а `agent_events` хранит `agent_name`
// текстом, то есть история от строки ключа не зависит. При этом UI обещает
// «Удалить ключ», а GET /api/mcp-keys показывает только строки с
// `revoked_at IS NULL` — отозванные ключи просто копились в таблице невидимыми.
//
// Теперь строка удаляется физически. Агент-worker по-прежнему деактивируется,
// чтобы агент исчез с вкладки «Агенты» Flow Board.
// ============================================================================
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ keyHash: string }> },
) {
  try {
    const { searchParams } = new URL(request.url);
    const init_data = searchParams.get('init_data') as string | null;

    if (!init_data) {
      return NextResponse.json(
        { error: 'missing_init_data' },
        { status: 400 },
      );
    }

    const authResult = await authenticateAndGetWorkspaces(init_data);
    if (authResult.error) return authResult.error;

    const { workspaceIds } = authResult;

    if (workspaceIds.length === 0) {
      return NextResponse.json(
        { error: 'not_found', message: 'Key not found' },
        { status: 404 },
      );
    }

    const { keyHash } = await params;

    const supabase = createServerClient();

    // Hard delete: только ключи из досок пользователя. Фильтра по revoked_at
    // нет намеренно — удалить можно и уже отозванную строку (дочистка).
    const { data, error } = await supabase
      .from('mcp_agent_keys')
      .delete()
      .eq('key_hash', keyHash)
      .in('workspace_id', workspaceIds)
      .select('id, agent_name, workspace_id');

    if (error) {
      console.error('DELETE /api/mcp-keys DB delete error:', error);
      return NextResponse.json(
        { error: 'internal_error', message: 'Database error' },
        { status: 500 },
      );
    }

    if (!data || data.length === 0) {
      return NextResponse.json(
        { error: 'not_found', message: 'Key not found' },
        { status: 404 },
      );
    }

    // Вариант А: при удалении MCP-ключа деактивируем связанных агентов-worker
    // на этой доске, чтобы они исчезли с вкладки «Агенты» Flow Board.
    // Связь: mcp_agent_keys.agent_name → workers.source_id = 'agent::' || agent_name.
    // Строки приходят из DELETE ... RETURNING (`.delete().select(...)`).
    for (const row of data) {
      const agentName = (row as { agent_name: string | null }).agent_name;
      const deletedWorkspaceId = (row as { workspace_id: string }).workspace_id;
      if (!agentName || !deletedWorkspaceId) continue;

      const sourceId = 'agent::' + agentName;
      const { error: deactivateError } = await supabase
        .from('workers')
        .update({ is_active: false })
        .eq('workspace_id', deletedWorkspaceId)
        .eq('type', 'agent')
        .eq('source_id', sourceId)
        .eq('is_active', true);

      if (deactivateError) {
        console.error(
          'DELETE /api/mcp-keys: failed to deactivate agent worker',
          deactivateError,
        );
        // Не прерываем — ключ уже удалён, деактивация агента — лучшая попытка.
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/mcp-keys error:', err);
    return NextResponse.json(
      { error: 'internal_error', message: 'Internal server error' },
      { status: 500 },
    );
  }
}