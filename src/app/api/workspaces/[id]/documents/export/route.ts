import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import { createServerClient } from '../../../../../../../lib/supabase';
import { createZip } from '../../../../../../../lib/server/zip';

export const runtime = 'nodejs';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

function safeFileName(name: string): string {
  const base = (name.split(/[\\/]/).pop() || 'document').trim();
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'document';
}

function uniqueFileName(name: string, used: Set<string>): string {
  let candidate = name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let index = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}-${index++}${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * GET /api/workspaces/[id]/documents/export
 * Скачать базу знаний workspace одним zip-архивом: README.md + документы.
 * Документы со status=failed (включая секреты) не экспортируются.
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

    const { data: docs, error: docsError } = await (supabase as any)
      .from('workspace_documents')
      .select('id, filename, title, description, tags, status, storage_path, error_code')
      .eq('workspace_id', workspaceId)
      .neq('status', 'failed')
      .order('created_at', { ascending: true });

    if (docsError) {
      console.error('documents export: list error', docsError);
      return NextResponse.json({ success: false, error: 'database_error' }, { status: 500 });
    }

    const entries: Array<{ name: string; data: Buffer }> = [];
    const used = new Set<string>(['readme.md']);
    const indexLines = [
      '<!-- onitask-kb-export -->',
      '# База знаний',
      '',
      'Экспорт документов рабочего пространства Onitask.',
      '',
    ];

    for (const rawDoc of (docs ?? []) as Array<Record<string, unknown>>) {
      const originalName = String(rawDoc.filename ?? 'document.md');
      const storagePath =
        typeof rawDoc.storage_path === 'string' && rawDoc.storage_path
          ? rawDoc.storage_path
          : `${workspaceId}/${originalName}`;
      const { data: blob, error: downloadError } = await supabase.storage
        .from('documents')
        .download(storagePath);
      if (downloadError || !blob) {
        console.warn('documents export: skip missing file', originalName);
        continue;
      }
      const buffer = Buffer.from(await blob.arrayBuffer());
      const exportName = uniqueFileName(safeFileName(originalName), used);
      entries.push({ name: exportName, data: buffer });
      const title = String(rawDoc.title || originalName).replace(/[\[\]]/g, '');
      const description =
        typeof rawDoc.description === 'string' && rawDoc.description.trim()
          ? ` — ${rawDoc.description.trim()}`
          : '';
      indexLines.push(`- [${title}](${encodeURI(exportName)})${description}`);
    }

    entries.unshift({
      name: 'README.md',
      data: Buffer.from(indexLines.join('\n') + '\n', 'utf8'),
    });

    const zip = createZip(entries);
    return new Response(new Uint8Array(zip), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="onitask-knowledge-base.zip"',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    console.error('documents export: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
