import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '@/lib/telegram/validate';
import { createServerClient } from '../../../../../../lib/supabase';
import {
  lintDocument,
  normalizeDocRef,
  type DocumentLintResult,
} from '../../../../../../lib/shared/docKnowledge';

// Re-export types from DocumentsCard for consistency
export type { ServerDocument, DocumentStatus } from '@/components/desk-create/DocumentsCard';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const BACKGROUND_WORKER_SECRET = process.env.BACKGROUND_WORKER_SECRET || '';
const MAX_FILE_SIZE = 512 * 1024; // 512KB
const MAX_FILES_PER_REQUEST = 20;
const ALLOWED_TYPES = ['text/markdown', 'text/plain', 'application/octet-stream'];
const ALLOWED_EXTENSIONS = ['.md', '.txt'];

function getFileExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  return lastDot >= 0 ? filename.slice(lastDot).toLowerCase() : '';
}

/**
 * Режим защиты от секретов при загрузке документов.
 * block (по умолчанию) — high-confidence секреты не дают загрузить файл;
 * warn — файл загружается, но находки сохраняются для UI (для плавной раскатки).
 */
function secretGuardMode(): 'block' | 'warn' {
  const raw = (process.env.DOC_SECRET_GUARD_MODE || 'block').toLowerCase();
  return raw === 'warn' ? 'warn' : 'block';
}

/**
 * Resolve MIME type from file extension.
 * Supabase Storage bucket 'documents' has allowed_mime_types: ['text/markdown', 'text/plain'].
 * Browser's file.type is unreliable (often '' or 'application/octet-stream').
 */
function resolveContentType(filename: string, fileType?: string): string {
  if (fileType === 'text/markdown' || fileType === 'text/plain') return fileType;
  const ext = getFileExtension(filename);
  return ext === '.md' ? 'text/markdown' : 'text/plain';
}

/**
 * SHA-256 содержимого файла.
 *
 * Раньше здесь была сумма байт по модулю миллион плюс длина
 * (`checksum_${sum}_${len}`). Это не хеш: коллизии тривиальны, а
 * `workspace_documents.checksum` нигде не использовался — повторная загрузка
 * одного и того же файла создавала новый документ и новый набор чанков.
 * Настоящий SHA-256 позволяет отсекать дубли по содержимому.
 */
async function computeChecksum(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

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
      return NextResponse.json({ success: false, error: validation.error || 'invalid_init_data' }, { status: 401 });
    }
    const supabase = createServerClient();

    // Resolve Telegram user ID to profile ID
    const { data: profileData, error: profileError } = await supabase
      .from('profiles')
      .select('id')
      .eq('telegram_id', Number(validation.user.id))
      .maybeSingle();

    if (profileError) {
      console.error('documents: profile query error', profileError);
      return NextResponse.json({ success: false, error: 'database_error' }, { status: 500 });
    }

    if (!profileData) {
      return NextResponse.json({ success: false, error: 'profile_not_found' }, { status: 404 });
    }

    // Verify user has access to this workspace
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

    // Parse multipart form data
    const formData = await req.formData();
    const files = formData.getAll('files') as File[];

    if (files.length === 0) {
      return NextResponse.json({ success: false, error: 'no_files_provided' }, { status: 400 });
    }

    if (files.length > MAX_FILES_PER_REQUEST) {
      return NextResponse.json({ success: false, error: `max_${MAX_FILES_PER_REQUEST}_files_allowed` }, { status: 400 });
    }

    // Validate files
    for (const file of files) {
      const ext = getFileExtension(file.name);
      if (!ALLOWED_EXTENSIONS.includes(ext)) {
        return NextResponse.json(
          { success: false, error: `invalid_file_type: ${file.name}`, allowed: ALLOWED_EXTENSIONS },
          { status: 400 }
        );
      }
      if (file.size > MAX_FILE_SIZE) {
        return NextResponse.json(
          { success: false, error: `file_too_large: ${file.name}`, max_size: MAX_FILE_SIZE },
          { status: 400 }
        );
      }
    }

    // Check doc_kb_config limits
    const { data: settings } = await supabase
      .from('workspace_settings')
      .select('doc_kb_config')
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    const docConfig = (settings as any)?.doc_kb_config || {};
    const maxFiles = docConfig.max_files || 20;
    const maxTotalBytes = docConfig.max_total_bytes || 5 * 1024 * 1024;

    const { count: existingCount } = await supabase
      .from('workspace_documents')
      .select('*', { count: 'exact', head: true })
      .eq('workspace_id', workspaceId);

    if ((existingCount || 0) + files.length > maxFiles) {
      return NextResponse.json(
        { success: false, error: 'max_files_limit_reached', max_files: maxFiles },
        { status: 400 }
      );
    }

    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    const { data: existingDocs } = await supabase
      .from('workspace_documents')
      .select('size_bytes')
      .eq('workspace_id', workspaceId);

    const existingTotalSize = (existingDocs || []).reduce((sum: number, doc: any) => sum + (doc.size_bytes || 0), 0);
    if (existingTotalSize + totalSize > maxTotalBytes) {
      return NextResponse.json(
        { success: false, error: 'max_total_size_limit_reached', max_total_bytes: maxTotalBytes },
        { status: 400 }
      );
    }

    // ── Отсечение дублей по содержимому (миграция 133) ──────────────────────
    //
    // Критерий — СОДЕРЖИМОЕ (SHA-256), а не имя файла: `DESIGN.md` и
    // `design-copy.md` с одинаковыми байтами дают одинаковый хеш.
    //
    // Проверка делается ДО записи в Storage. Иначе дубль сначала лёг бы на диск,
    // потом пришлось бы его оттуда вычищать, — лишняя работа с файлами и лишнее
    // окно, в котором файл существует без записи в БД.
    //
    // Два уровня защиты. Этот — понятная ошибка с именем файла. Второй —
    // уникальный индекс в БД, потому что проверка в приложении не защищает от
    // гонки: два параллельных запроса оба увидят, что такого документа нет, и
    // оба вставят. Поэтому ниже дополнительно обрабатывается 23505.
    const filesWithChecksums: { file: File; checksum: string; buffer: ArrayBuffer }[] = [];
    for (const file of files) {
      const buffer = await file.arrayBuffer();
      filesWithChecksums.push({ file, checksum: await computeChecksum(buffer), buffer });
    }

    const existingChecksums = new Map<string, string>(); // checksum → filename
    const { data: existingForDedup } = await supabase
      .from('workspace_documents')
      .select('id, filename, checksum')
      .eq('workspace_id', workspaceId)
      .not('checksum', 'is', null);

    for (const row of (existingForDedup as any[]) || []) {
      if (row.checksum && !existingChecksums.has(row.checksum)) {
        existingChecksums.set(row.checksum, row.filename);
      }
    }

    const seenInRequest = new Map<string, string>();
    for (const { file, checksum } of filesWithChecksums) {
      const prior = existingChecksums.get(checksum) ?? seenInRequest.get(checksum);
      if (prior) {
        return NextResponse.json(
          {
            success: false,
            error: 'duplicate_document',
            message:
              prior === file.name
                ? `Файл «${file.name}» уже загружен`
                : `Содержимое файла «${file.name}» совпадает с уже загруженным «${prior}»`,
            filename: file.name,
            duplicate_of: prior,
          },
          { status: 409 }
        );
      }
      seenInRequest.set(checksum, file.name);
    }

    // ── Разбор Markdown, линт и секреты — ДО записи в Storage/эмбеддинги ────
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
      ...(((existingForDedup as Array<{ filename?: string }> | null) ?? [])
        .map((row) => row.filename)
        .filter((name): name is string => typeof name === 'string' && name.length > 0)),
      ...files.map((file) => file.name),
    ];

    type PreparedFile = {
      file: File;
      checksum: string;
      buffer: ArrayBuffer;
      lint: DocumentLintResult;
    };
    const preparedFiles: PreparedFile[] = filesWithChecksums.map(({ file, checksum, buffer }) => {
      const raw = new TextDecoder('utf-8').decode(buffer);
      return {
        file,
        checksum,
        buffer,
        lint: lintDocument({ filename: file.name, raw, knownDocNames, taskPrefix }),
      };
    });

    if (secretGuardMode() === 'block') {
      const blocked = preparedFiles
        .map(({ file, lint }) => ({
          filename: file.name,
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
        const first = blocked[0];
        return NextResponse.json(
          {
            success: false,
            error: 'secret_detected',
            message:
              `Файл «${first.filename}» не загружен: найдены секреты. Исправьте документ и загрузите снова.`,
            files: blocked,
          },
          { status: 422 }
        );
      }
    }

    // Upload files
    const uploadedDocuments = [];
    const queueJobs = [];
    const docIdByName = new Map<string, string>();
    for (const row of ((existingForDedup as Array<{ id?: string; filename?: string }> | null) ?? [])) {
      if (row.id && row.filename) docIdByName.set(normalizeDocRef(row.filename), row.id);
    }

    for (const { file, checksum, buffer, lint } of preparedFiles) {
      const fileBuffer = buffer;
      const ext = getFileExtension(file.name);
      const filename = `${crypto.randomUUID()}${ext}`;
      const storagePath = `${workspaceId}/${filename}`;

      // Use extension-based content type because browser file.type is unreliable
      const resolvedContentType = resolveContentType(file.name, file.type);

      const { error: uploadError } = await supabase.storage
        .from('documents')
        .upload(storagePath, new Uint8Array(fileBuffer), {
          contentType: resolvedContentType,
          upsert: false,
        });

      if (uploadError) {
        console.error('documents: upload error', uploadError);
        continue;
      }

      // Insert into workspace_documents
      const insertPayload = {
        workspace_id: workspaceId,
        filename: file.name,
        file_type: ext === '.md' ? 'markdown' : 'text',
        size_bytes: file.size,
        checksum,
        chunk_count: 0,
        status: 'processing' as const,
        uploaded_by: workerData.id,
        storage_path: storagePath,
        // Метаданные Markdown-базы знаний (миграция 193)
        title: lint.parsed.title,
        description: lint.parsed.description,
        doc_type: lint.parsed.docType,
        doc_status: lint.parsed.docStatus,
        trust: lint.parsed.trust,
        stale_after: lint.parsed.staleAfter,
        tags: lint.parsed.tags,
        frontmatter: lint.parsed.frontmatter,
        lint_summary: lint.summary,
        error_code: null,
      };
      const { data: docData, error: docError } = await supabase
        .from('workspace_documents')
        .insert(insertPayload as any)
        .select()
        .single();

      if (docError) {
        // 23505 = гонка: параллельный запрос успел вставить тот же документ
        // раньше, чем мы соизмерили. Проверка выше этого не видит, поэтому
        // финальное слово за БД. Файл из Storage убираем — он не нужен,
        // дубль всё равно не создастся.
        if (docError.code === '23505') {
          console.warn(
            `documents: duplicate rejected by unique index (race): ${file.name}`,
          );
          await supabase.storage.from('documents').remove([storagePath]);
          uploadedDocuments.push({
            filename: file.name,
            rejected: true,
            reason: 'duplicate_document',
            duplicate_of: existingChecksums.get(checksum) ?? null,
          } as any);
          continue;
        }
        console.error('documents: insert error', docError);
        await supabase.storage.from('documents').remove([storagePath]);
        continue;
      }

      uploadedDocuments.push(docData);
      if (docData?.id) docIdByName.set(normalizeDocRef(file.name), docData.id);

      // Находки линта/секретов и связи документа (миграция 193)
      if (lint.findings.length > 0 && docData?.id) {
        const { error: findingsError } = await (supabase as any)
          .from('workspace_document_findings')
          .insert(
            lint.findings.map((finding) => ({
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
          console.error('documents: findings insert error', findingsError);
        }
      }

      if (lint.links.length > 0 && docData?.id) {
        const linkRows = lint.links.slice(0, 200).map((link) => ({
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
          console.error('documents: links insert error', linksError);
        }
      }

      // Add to enrichment_queue for doc_process
      const { data: queueData, error: queueError } = await supabase
        .from('enrichment_queue')
        .insert({
          workspace_id: workspaceId,
          type: 'doc_process',
          payload: {
            document_id: docData.id,
            storage_path: storagePath,
            filename: file.name,
          },
          status: 'pending',
        })
        .select()
        .single();

      if (queueError) {
        console.error('documents: queue insert error', queueError);
      } else {
        queueJobs.push(queueData);
      }
    }

    // Fire-and-forget: trigger doc-process Edge Function immediately (P1-6).
    // Функция требует Bearer background_worker_secret; без env не вызываем —
    // очередь заберёт cron doc-process-tick (≤2 мин).
    if (SUPABASE_URL && BACKGROUND_WORKER_SECRET && queueJobs.length > 0) {
      void fetch(`${SUPABASE_URL}/functions/v1/doc-process`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${BACKGROUND_WORKER_SECRET}`,
          'X-Client-Info': 'onitask-documents-api',
        },
        body: JSON.stringify({ workspace_id: workspaceId }),
      }).catch((e) => {
        console.error('documents: doc-process trigger failed (non-fatal, cron picks queue)', e);
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        documents: uploadedDocuments,
        queue_jobs: queueJobs.length,
      },
    });
  } catch (err) {
    console.error('documents: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}

/**
 * GET /api/workspaces/[id]/documents - List workspace documents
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
      return NextResponse.json({ success: false, error: validation.error || 'invalid_init_data' }, { status: 401 });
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

    const { data: docs, error: docsError } = await supabase
      .from('workspace_documents')
      .select('*')
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: false });

    if (docsError) {
      console.error('documents: list error', docsError);
      return NextResponse.json({ success: false, error: 'database_error' }, { status: 500 });
    }

    const documentList = (docs || []) as Array<{ id: string } & Record<string, unknown>>;
    const findingsByDoc = new Map<string, unknown[]>();
    const linksByFrom = new Map<string, unknown[]>();
    const backlinksByTo = new Map<string, unknown[]>();
    const fileNameById = new Map(
      documentList.map((doc) => [doc.id, String(doc.filename ?? '')])
    );
    const { data: linkRows, error: linksError } = await (supabase as any)
      .from('workspace_doc_links')
      .select('from_document_id, to_document_id, to_task_id, target_kind, target_ref, relation_type')
      .eq('workspace_id', workspaceId);
    if (linksError) {
      console.error('documents: links list error', linksError);
    } else {
      for (const link of ((linkRows as Array<Record<string, unknown>> | null) ?? [])) {
        const fromId = String(link.from_document_id ?? '');
        const toId = link.to_document_id ? String(link.to_document_id) : null;
        const outList = linksByFrom.get(fromId) ?? [];
        outList.push({
          target_kind: link.target_kind,
          target_ref: link.target_ref,
          to_document_id: toId,
          to_task_id: link.to_task_id ?? null,
          relation_type: link.relation_type,
        });
        linksByFrom.set(fromId, outList);
        if (toId) {
          const inList = backlinksByTo.get(toId) ?? [];
          inList.push({
            from_document_id: fromId,
            from_filename: fileNameById.get(fromId) ?? '',
            relation_type: link.relation_type,
          });
          backlinksByTo.set(toId, inList);
        }
      }
    }
    if (documentList.length > 0) {
      const { data: findings, error: findingsError } = await (supabase as any)
        .from('workspace_document_findings')
        .select('document_id, code, severity, message, line_no, section')
        .in(
          'document_id',
          documentList.map((doc) => doc.id)
        )
        .order('created_at', { ascending: true });
      if (findingsError) {
        console.error('documents: findings list error', findingsError);
      } else {
        for (const finding of ((findings as Array<{ document_id: string }> | null) ?? [])) {
          const list = findingsByDoc.get(finding.document_id) ?? [];
          list.push(finding);
          findingsByDoc.set(finding.document_id, list);
        }
      }
    }

    return NextResponse.json({
      success: true,
      data: {
        documents: documentList.map((doc) => ({
          ...doc,
          findings: findingsByDoc.get(doc.id) ?? [],
          links: linksByFrom.get(doc.id) ?? [],
          backlinks: backlinksByTo.get(doc.id) ?? [],
        })),
      },
    });
  } catch (err) {
    console.error('documents: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}

export async function DELETE(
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
      return NextResponse.json({ success: false, error: validation.error || 'invalid_init_data' }, { status: 401 });
    }

    const url = new URL(req.url);
    const documentId = url.pathname.split('/').pop();

    if (!documentId) {
      return NextResponse.json({ success: false, error: 'missing_document_id' }, { status: 400 });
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
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('source_id', profileData.id)
      .eq('is_active', true)
      .maybeSingle();

    if (workerError || !workerData) {
      return NextResponse.json({ success: false, error: 'forbidden' }, { status: 403 });
    }

    const { data: docData, error: docError } = await supabase
      .from('workspace_documents')
      .select('*')
      .eq('id', documentId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (docError || !docData) {
      return NextResponse.json({ success: false, error: 'document_not_found' }, { status: 404 });
    }

    // Delete from Supabase Storage using multiple possible paths (fallback strategy)
    // The file might be stored under different paths depending on when it was uploaded:
    // - New uploads (route.ts): {workspace_id}/{uuid}.{ext} via storage_path
    // - Old uploads (pre-migration 022): {workspace_id}/{original_uuid}.{ext} or {workspace_id}/{filename}
    const docAny = docData as any;
    const ext = getFileExtension(docAny.filename);
    const storagePathsToDelete = [];

    // Priority 1: Exact storage_path from DB (set by migration 022 for old records, auto-set for new)
    if (docAny.storage_path) {
      storagePathsToDelete.push(docAny.storage_path);
    }

    // Priority 2: {workspace_id}/{uuid}{ext} — the actual upload path format
    // For new records, storage_path should already cover this.
    // For old records after migration 022, storage_path is NULL, so we generate it.
    const uuidFilename = `${crypto.randomUUID().replace(/-/g, '')}${ext}`;
    storagePathsToDelete.push(`${workspaceId}/${uuidFilename}`);

    // Priority 3: {workspace_id}/{filename} — original filename
    storagePathsToDelete.push(`${workspaceId}/${docAny.filename}`);

    // Try each path, ignore errors (file may not exist or may have been deleted already)
    let storageDeleted = false;
    for (const path of storagePathsToDelete) {
      const { error: storageError } = await supabase.storage.from('documents').remove([path]);
      if (!storageError) {
        storageDeleted = true;
        console.log(`documents: deleted from storage at path: ${path}`);
        break;
      }
      // 404 = file not found at this path, try next
      if (storageError.message?.includes('404') || storageError.message?.includes('not found')) {
        console.log(`documents: storage path not found, trying next: ${path}`);
        continue;
      }
      console.warn(`documents: storage delete error for path ${path}:`, storageError);
    }

    if (!storageDeleted) {
      console.warn(`documents: could not delete file from storage for document ${documentId}, but will delete DB record`);
    }

    const { error: deleteError } = await supabase
      .from('workspace_documents')
      .delete()
      .eq('id', documentId);

    if (deleteError) {
      console.error('documents: delete error', deleteError);
      return NextResponse.json({ success: false, error: 'delete_failed' }, { status: 400 });
    }

    await supabase
      .from('enrichment_queue')
      .delete()
      .eq('workspace_id', workspaceId)
      .eq('type', 'doc_process')
      .eq('payload->>document_id', documentId as any)
      .eq('status', 'pending');

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('documents: unexpected error', err);
    return NextResponse.json({ success: false, error: 'internal_error' }, { status: 500 });
  }
}