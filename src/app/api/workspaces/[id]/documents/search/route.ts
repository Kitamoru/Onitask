import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import { createServerClient } from '../../../../../../../lib/supabase';
import {
  clampDocSearchLimit,
  makeDocSearchSnippet,
  mapDocSearchSource,
} from '../../../../../../../lib/shared/docSearch';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/workspaces/[id]/documents/search?q=...&limit=&document_id=
 * Локальный лексический поиск по чанкам документов (FTS + trigram/fuzzy).
 * Без вызова внешних эмбеддингов; права проверяются по Telegram initData.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!TELEGRAM_BOT_TOKEN) {
    return NextResponse.json({ success: false, error: 'server_configuration_error' }, { status: 500 });
  }

  try {
    const initData = req.headers.get('x-telegram-init-data') || '';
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

    const url = new URL(req.url);
    const query = (url.searchParams.get('q') || '').trim();
    if (!query || query.length > 300) {
      return NextResponse.json({ success: false, error: 'invalid_query' }, { status: 400 });
    }

    const documentId = url.searchParams.get('document_id') || null;
    if (documentId && !UUID_RE.test(documentId)) {
      return NextResponse.json({ success: false, error: 'invalid_document_id' }, { status: 400 });
    }

    const limitRaw = url.searchParams.get('limit');
    const limit = clampDocSearchLimit(limitRaw === null ? undefined : Number(limitRaw));

    const { id: workspaceId } = await params;
    const supabase = createServerClient();

    const { data: profileData } = await supabase
      .from('profiles')
      .select('id')
      .eq('telegram_id', Number(validation.user.id))
      .maybeSingle();

    if (!profileData) {
      return NextResponse.json({ success: false, error: 'profile_not_found' }, { status: 404 });
    }

    const { data: workerData, error: workerError } = await supabase
      .from('workers')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('source_id', profileData.id)
      .eq('is_active', true)
      .maybeSingle();

    if (workerError || !workerData) {
      return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
    }

    const anySupabase = supabase as any;
    const { data, error } = await anySupabase.rpc('search_doc_chunks', {
      p_workspace_id: workspaceId,
      p_query: query,
      p_match_count: limit,
      p_query_embedding: null,
      p_min_similarity: 0.68,
      p_document_id: documentId,
    });

    if (error) {
      console.error('documents search error', error);
      return NextResponse.json({ success: false, error: 'search_failed' }, { status: 500 });
    }

    const items = ((data ?? []) as Array<Record<string, unknown>>)
      .slice(0, limit)
      .map((row) => ({
        chunk_id: String(row.chunk_id ?? ''),
        document_id: String(row.document_id ?? ''),
        filename: String(row.filename ?? ''),
        title: String(row.doc_title ?? row.filename ?? ''),
        section: String(row.section ?? ''),
        snippet: makeDocSearchSnippet(String(row.content ?? ''), query),
        score: typeof row.score === 'number' ? row.score : Number(row.score ?? 0),
        source: mapDocSearchSource(row.channels),
      }));

    return NextResponse.json({
      success: true,
      data: { items, total: items.length },
    });
  } catch (err) {
    console.error('documents search unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
