import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import { createServerClient } from '../../../../../../../lib/supabase';
import {
  lintDocument,
  normalizeDocRef,
  type DocumentLintResult,
} from '../../../../../../../lib/shared/docKnowledge';
import { readZip } from '../../../../../../../lib/server/zip';

export const runtime = 'nodejs';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const BACKGROUND_WORKER_SECRET = process.env.BACKGROUND_WORKER_SECRET || '';
const MAX_FILE_SIZE = 512 * 1024;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = ['.md', '.txt'];

function getFileExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  return lastDot >= 0 ? filename.slice(lastDot).toLowerCase() : '';
}

function secretGuardMode(): 'block' | 'warn' {
  const raw = (process.env.DOC_SECRET_GUARD_MODE || 'block').toLowerCase();
  return raw === 'warn' ? 'warn' : 'block';
}

async function computeChecksum(data: Buffer): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    data as unknown as ArrayBuffer
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * POST /api/workspaces/[id]/documents/import
 * Импорт KB-пакета (zip: README.md + .md/.txt). Тот же безопасный пайплайн,
 * что и загрузка файлов: проверка путей/размеров zip, дедупликация по SHA-256,
 * скан секретов до Storage/эмбеддингов, метаданные/находки/связи, очередь doc_process.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!TELEGRAM_BOT_TOKEN) {
    return NextResponse.json({ success: false, error: 'server_configuration_error' }, { status: 500 });
  }

  try {
    const { id: workspaceId } = await params;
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
      .select('id, role')
      .eq('workspace_id', workspaceId)
      .eq('source_id', profileData.id)
      .eq('is_active', true)
      .maybeSingle();
    if (workerError || !workerData) {
      return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
    }

    const formData = await req.formData();
    const file = formData.get('file') as File | null;
    if (!file || typeof (file as { arrayBuffer?: unknown }).arrayBuffer !== 'function') {
      return NextResponse.json({ success: false, error: 'no_archive_provided' }, { status: 400 });
    }
    if (file.size > MAX_ARCHIVE_BYTES) {
      return NextResponse.json(
        { success: false, error: 'archive_too_large', max_size: MAX_ARCHIVE_BYTES },
        { status: 400 }
      );
    }

    const { data: settings } = await supabase
      .from('workspace_settings')
      .select('doc_kb_config')
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    const docConfig = (settings as { doc_kb_config?: Record<string, unknown> } | null)?.doc_kb_config || {};
    const maxFiles =
      typeof docConfig.max_files === 'number' && docConfig.max_files > 0
        ? docConfig.max_files
        : 20;
    const maxTotalBytes =
      typeof docConfig.max_total_bytes === 'number' && docConfig.max_total_bytes > 0
        ? docConfig.max_total_bytes
        : 5 * 1024 * 1024;

    const { data: existingDocsRows } = await (supabase as any)
      .from('workspace_documents')
      .select('id, filename, checksum, size_bytes')
      .eq('workspace_id', workspaceId);
    const existingDocs = ((existingDocsRows ?? []) as Array<{
      id: string;
      filename: string;
      checksum?: string | null;
      size_bytes?: number | null;
    }>);
    const existingTotalSize = existingDocs.reduce(
      (sum, doc) => sum + (doc.size_bytes || 0),
      0
    );
    const maxEntries = maxFiles - existingDocs.length;
    if (maxEntries <= 0) {
      return NextResponse.json(
        { success: false, error: 'max_files_limit_reached', max_files: maxFiles },
        { status: 400 }
      );
    }
    const remainingBytes = maxTotalBytes - existingTotalSize;
    if (remainingBytes <= 0) {
      return NextResponse.json(
        { success: false, error: 'max_total_size_limit_reached', max_total_bytes: maxTotalBytes },
        { status: 400 }
      );
    }

    let entries: Array<{ name: string; data: Buffer }>;
    try {
      const archiveBuffer = Buffer.from(await file.arrayBuffer());
      entries = readZip(archiveBuffer, {
        // Запас на служебные файлы архива (например, README.md индекса):
        // реальный лимит документов проверяется после фильтрации ниже.
        maxEntries: Math.min(200, maxEntries + 10),
        maxTotalBytes: remainingBytes,
        maxEntryBytes: MAX_FILE_SIZE,
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'zip_invalid';
      return NextResponse.json(
        { success: false, error: 'invalid_archive', code },
        { status: 400 }
      );
    }

    const seenNames = new Set<string>();
    const supportedInputs: Array<{ name: string; ext: string; data: Buffer; raw: string }> = [];
    for (const entry of entries) {
      const name = entry.name.trim();
      const ext = getFileExtension(name);
      if (!ALLOWED_EXTENSIONS.includes(ext)) continue;
      // Служебный README, сгенерированный экспортом Onitask, не импортируем
      // как документ (иначе roundtrip съедает лишний слот max_files).
      if (/(^|\/)README\.md$/i.test(name)) {
        const head = entry.data.subarray(0, 64).toString('utf8');
        if (head.includes('<!-- onitask-kb-export -->')) continue;
      }
      if (name.length > 300) {
        return NextResponse.json({ success: false, error: 'filename_too_long' }, { status: 400 });
      }
      const key = name.toLowerCase();
      if (seenNames.has(key)) {
        return NextResponse.json(
          { success: false, error: 'duplicate_filename_in_archive', filename: name },
          { status: 400 }
        );
      }
      seenNames.add(key);
      supportedInputs.push({
        name,
        ext,
        data: entry.data,
        raw: new TextDecoder('utf-8').decode(entry.data),
      });
    }

    if (supportedInputs.length === 0) {
      return NextResponse.json({ success: false, error: 'no_supported_files' }, { status: 400 });
    }
    if (existingDocs.length + supportedInputs.length > maxFiles) {
      return NextResponse.json(
        { success: false, error: 'max_files_limit_reached', max_files: maxFiles },
        { status: 400 }
      );
    }

    const existingChecksums = new Map<string, string>();
    for (const doc of existingDocs) {
      if (doc.checksum && !existingChecksums.has(doc.checksum)) {
        existingChecksums.set(doc.checksum, doc.filename);
      }
    }
    const seenInArchive = new Map<string, string>();

    const preparedFiles: Array<{
      name: string;
      ext: string;
      data: Buffer;
      checksum: string;
      lint: DocumentLintResult;
    }> = [];

    const { data: workspaceRow } = await supabase
      .from('workspaces')
      .select('task_prefix')
      .eq('id', workspaceId)
      .maybeSingle();
    const taskPrefix =
      typeof (workspaceRow as { task_prefix?: unknown } | null)?.task_prefix === 'string'
        ? (workspaceRow as { task_prefix: string }).task_prefix
        : null;
    const knownDocNames = [
      ...existingDocs.map((doc) => doc.filename),
      ...supportedInputs.map((item) => item.name),
    ];

    for (const item of supportedInputs) {
      const checksum = await computeChecksum(item.data);
      const prior = existingChecksums.get(checksum) ?? seenInArchive.get(checksum);
      if (prior) {
        return NextResponse.json(
          {
            success: false,
            error: 'duplicate_document',
            message:
              prior === item.name
                ? `Файл «${item.name}» уже загружен`
                : `Содержимое файла «${item.name}» совпадает с «${prior}»`,
            filename: item.name,
            duplicate_of: prior,
          },
          { status: 409 }
        );
      }
      seenInArchive.set(checksum, item.name);
      const lint = lintDocument({
        filename: item.name,
        raw: item.raw,
        knownDocNames,
        taskPrefix,
      });
      preparedFiles.push({
        name: item.name,
        ext: item.ext,
        data: item.data,
        checksum,
        lint,
      });
    }

    if (secretGuardMode() === 'block') {
      const blocked = preparedFiles
        .map(({ name, lint }) => ({
          filename: name,
          findings: lint.findings
            .filter((finding) => finding.code === 'secret_detected')
            .map((finding) => ({
              code: finding.code,
              severity: finding.severity,
              line_no: finding.line_no,
              message: finding.message,
            })),
        }))
        .filter((item) => item.findings.length > 0);
      if (blocked.length > 0) {
        return NextResponse.json(
          {
            success: false,
            error: 'secret_detected',
            message: `Файл «${blocked[0].filename}» не импортирован: найдены секреты.`,
            files: blocked,
          },
          { status: 422 }
        );
      }
    }

    const uploadedDocuments: unknown[] = [];
    const queueJobs: unknown[] = [];
    const docIdByName = new Map<string, string>();
    for (const doc of existingDocs) {
      docIdByName.set(normalizeDocRef(doc.filename), doc.id);
    }

    for (const item of preparedFiles) {
      const storagePath = `${workspaceId}/${crypto.randomUUID()}${item.ext}`;
      const contentType = item.ext === '.md' ? 'text/markdown' : 'text/plain';
      const { error: uploadError } = await supabase.storage
        .from('documents')
        .upload(storagePath, new Uint8Array(item.data), {
          contentType,
          upsert: false,
        });
      if (uploadError) {
        console.error('documents import: upload error', uploadError);
        continue;
      }

      const insertPayload = {
        workspace_id: workspaceId,
        filename: item.name,
        file_type: item.ext === '.md' ? 'markdown' : 'text',
        size_bytes: item.data.length,
        checksum: item.checksum,
        chunk_count: 0,
        status: 'processing' as const,
        uploaded_by: workerData.id,
        storage_path: storagePath,
        title: item.lint.parsed.title,
        description: item.lint.parsed.description,
        doc_type: item.lint.parsed.docType,
        doc_status: item.lint.parsed.docStatus,
        trust: item.lint.parsed.trust,
        stale_after: item.lint.parsed.staleAfter,
        tags: item.lint.parsed.tags,
        frontmatter: item.lint.parsed.frontmatter,
        lint_summary: item.lint.summary,
        error_code: null,
      };
      const { data: docData, error: docError } = await supabase
        .from('workspace_documents')
        .insert(insertPayload as any)
        .select()
        .single();

      if (docError) {
        console.error('documents import: insert error', docError);
        await supabase.storage.from('documents').remove([storagePath]);
        if (docError.code === '23505') {
          uploadedDocuments.push({
            filename: item.name,
            rejected: true,
            reason: 'duplicate_document',
          });
        }
        continue;
      }

      uploadedDocuments.push(docData);
      if (docData?.id) docIdByName.set(normalizeDocRef(item.name), docData.id);

      if (item.lint.findings.length > 0 && docData?.id) {
        const { error: findingsError } = await (supabase as any)
          .from('workspace_document_findings')
          .insert(
            item.lint.findings.map((finding) => ({
              document_id: docData.id,
              workspace_id: workspaceId,
              code: finding.code,
              severity: finding.severity,
              message: finding.message,
              line_no: finding.line_no,
              section: finding.section,
            }))
          );
        if (findingsError) {
          console.error('documents import: findings insert error', findingsError);
        }
      }
      if (item.lint.links.length > 0 && docData?.id) {
        const linkRows = item.lint.links.slice(0, 200).map((link) => ({
          workspace_id: workspaceId,
          from_document_id: docData.id,
          to_document_id:
            link.targetKind === 'doc'
              ? docIdByName.get(normalizeDocRef(link.targetRef)) ?? null
              : null,
          target_kind: link.targetKind,
          target_ref: link.targetRef,
          relation_type: link.relationType,
        }));
        const { error: linksError } = await (supabase as any)
          .from('workspace_doc_links')
          .insert(linkRows);
        if (linksError) {
          console.error('documents import: links insert error', linksError);
        }
      }

      const { data: queueData, error: queueError } = await supabase
        .from('enrichment_queue')
        .insert({
          workspace_id: workspaceId,
          type: 'doc_process',
          payload: {
            document_id: docData.id,
            storage_path: storagePath,
            filename: item.name,
          },
          status: 'pending',
        })
        .select()
        .single();
      if (queueError) {
        console.error('documents import: queue insert error', queueError);
      } else {
        queueJobs.push(queueData);
      }
    }

    // P1-6: Bearer background_worker_secret; без env не вызываем — очередь
    // заберёт cron doc-process-tick (≤2 мин).
    if (SUPABASE_URL && BACKGROUND_WORKER_SECRET && queueJobs.length > 0) {
      void fetch(`${SUPABASE_URL}/functions/v1/doc-process`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${BACKGROUND_WORKER_SECRET}`,
          'X-Client-Info': 'onitask-documents-import',
        },
        body: JSON.stringify({ workspace_id: workspaceId }),
      }).catch((e) => {
        console.error('documents import: doc-process trigger failed (non-fatal, cron picks queue)', e);
      });
    }

    return NextResponse.json({
      success: true,
      data: { documents: uploadedDocuments, queue_jobs: queueJobs.length },
    });
  } catch (err) {
    console.error('documents import: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}
