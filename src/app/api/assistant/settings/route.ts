// src/app/api/assistant/settings/route.ts
// GET/POST /api/assistant/settings — настройки ассистента доски (owner/admin).
// GET  ?workspace_id=... → { settings, active_connector, chats }
// POST { workspace_id, connector_id, enabled, policy, audience, access_mode, web_enabled, files_enabled, chat_ids }

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  extractInitData,
  getActiveWorkerInWorkspace,
} from '../../../../../lib/api-auth';
import {
  ASSISTANT_AUDIENCES,
  ASSISTANT_POLICIES,
  isAssistantAccessMode,
  type AssistantAccessMode,
  type AssistantAudience,
  type AssistantPolicy,
} from '@/lib/server/assistant/policy';
import {
  disableAssistantSettings,
  getAssistantConnector,
  getAssistantSettings,
  getLinkedAssistantChats,
  isAssistantConnectorUsable,
  saveAssistantSettings,
  setAssistantChatFlags,
} from '@/lib/server/assistant/settings';

export const runtime = 'nodejs';

const ADMIN_ROLES = new Set(['owner', 'admin']);

async function requireAdmin(initData: string | undefined, workspaceId: string) {
  const auth = await authenticateRequest(initData);
  if (!auth.authenticated || !auth.profileId) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { success: false, error: auth.error || 'unauthorized' },
        { status: auth.status || 401 },
      ),
    };
  }
  const actor = await getActiveWorkerInWorkspace(auth.profileId, workspaceId);
  if (!actor || actor.type !== 'human' || !ADMIN_ROLES.has(actor.role ?? '')) {
    return {
      ok: false as const,
      response: NextResponse.json({ success: false, error: 'admin_required' }, { status: 403 }),
    };
  }
  return { ok: true as const, profileId: auth.profileId, actor };
}

async function loadPayload(workspaceId: string) {
  const [settings, chats] = await Promise.all([
    getAssistantSettings(workspaceId),
    getLinkedAssistantChats(workspaceId),
  ]);
  const activeConnector = settings ? await getAssistantConnector(settings.connector_id) : null;
  return {
    settings: settings
      ? {
          workspace_id: settings.workspace_id,
          connector_id: settings.connector_id,
          policy: settings.policy,
          audience: settings.audience,
          access_mode: settings.access_mode ?? 'read_only',
          web_enabled: settings.web_enabled,
          files_enabled: settings.files_enabled,
          history_limit: settings.history_limit,
          updated_at: settings.updated_at,
        }
      : null,
    active_connector: activeConnector
      ? {
          id: activeConnector.id,
          agent_name: activeConnector.agent_name,
          kind: activeConnector.kind,
          model: activeConnector.model,
          is_active: activeConnector.is_active,
          is_paused: activeConnector.is_paused,
          revoked_at: activeConnector.revoked_at,
          usable: isAssistantConnectorUsable(activeConnector, workspaceId),
        }
      : null,
    chats,
  };
}

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const initData =
      req.headers.get('x-init-data') ??
      req.headers.get('x-telegram-init-data') ??
      url.searchParams.get('init_data') ??
      undefined;
    const workspaceId = (url.searchParams.get('workspace_id') ?? '').trim();
    if (!workspaceId) {
      return NextResponse.json({ success: false, error: 'missing_workspace_id' }, { status: 400 });
    }
    const access = await requireAdmin(initData, workspaceId);
    if (!access.ok) return access.response;
    const data = await loadPayload(workspaceId);
    return NextResponse.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/assistant/settings error:', err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const initData = await extractInitData(req);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const workspaceId = typeof body.workspace_id === 'string' ? body.workspace_id.trim() : '';
    if (!workspaceId) {
      return NextResponse.json({ success: false, error: 'missing_workspace_id' }, { status: 400 });
    }
    const access = await requireAdmin(initData ?? (typeof body.init_data === 'string' ? body.init_data : undefined), workspaceId);
    if (!access.ok) return access.response;

    const enabled = body.enabled === true;
    const connectorId = typeof body.connector_id === 'string' ? body.connector_id.trim() : '';
    const policy = ASSISTANT_POLICIES.includes(body.policy as AssistantPolicy)
      ? (body.policy as AssistantPolicy)
      : 'kb_only';
    const audience = ASSISTANT_AUDIENCES.includes(body.audience as AssistantAudience)
      ? (body.audience as AssistantAudience)
      : 'members';
    if (body.access_mode !== undefined && !isAssistantAccessMode(body.access_mode)) {
      return NextResponse.json({ success: false, error: 'invalid_access_mode' }, { status: 400 });
    }
    const accessMode: AssistantAccessMode = isAssistantAccessMode(body.access_mode)
      ? body.access_mode
      : 'read_only';
    const webEnabled = body.web_enabled === true;
    const filesEnabled = body.files_enabled === true;

    let chatIds: number[] = [];
    if (body.chat_ids !== undefined) {
      if (!Array.isArray(body.chat_ids)) {
        return NextResponse.json({ success: false, error: 'invalid_chat_ids' }, { status: 400 });
      }
      chatIds = [...new Set(body.chat_ids.map((id) => Number(id)).filter((id) => Number.isFinite(id)))];
    }

    if (enabled) {
      if (!connectorId) {
        return NextResponse.json({ success: false, error: 'missing_connector_id' }, { status: 400 });
      }
      const connector = await getAssistantConnector(connectorId);
      if (!connector || connector.workspace_id !== workspaceId) {
        return NextResponse.json({ success: false, error: 'connector_not_found' }, { status: 404 });
      }
      if (connector.kind !== 'openai_chat') {
        return NextResponse.json({ success: false, error: 'connector_kind_unsupported' }, { status: 400 });
      }
      if (!connector.model || !connector.model.trim()) {
        return NextResponse.json({ success: false, error: 'model_required' }, { status: 400 });
      }
      if (!isAssistantConnectorUsable(connector, workspaceId)) {
        return NextResponse.json({ success: false, error: 'connector_unavailable' }, { status: 400 });
      }
      if (chatIds.length === 0) {
        return NextResponse.json({ success: false, error: 'no_chats_selected' }, { status: 400 });
      }
      // Оставляем только реально привязанные активные чаты доски.
      const chats = await getLinkedAssistantChats(workspaceId);
      const allowedIds = new Set(chats.map((chat) => Number(chat.chat_id)));
      chatIds = chatIds.filter((id) => allowedIds.has(id));
      if (chatIds.length === 0) {
        return NextResponse.json({ success: false, error: 'no_chats_selected' }, { status: 400 });
      }

      const saved = await saveAssistantSettings({
        workspaceId,
        connectorId,
        policy,
        audience,
        accessMode,
        webEnabled,
        filesEnabled,
        profileId: access.profileId,
      });
      if (!saved.ok) {
        return NextResponse.json({ success: false, error: saved.error }, { status: 500 });
      }
      const flags = await setAssistantChatFlags(workspaceId, chatIds);
      if (!flags.ok) {
        return NextResponse.json({ success: false, error: flags.error }, { status: 500 });
      }
    } else {
      const disabled = await disableAssistantSettings(workspaceId);
      if (!disabled.ok) {
        return NextResponse.json({ success: false, error: disabled.error }, { status: 500 });
      }
    }

    const data = await loadPayload(workspaceId);
    return NextResponse.json({ success: true, data });
  } catch (err) {
    console.error('POST /api/assistant/settings error:', err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
