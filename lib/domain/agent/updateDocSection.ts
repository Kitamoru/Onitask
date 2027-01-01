// lib/domain/agent/updateDocSection.ts
// update_doc_section — агент аккуратно дописывает/заменяет короткую секцию
// в markdown-документе KB (ONIT-113). Без создания новых документов, кроме
// единственного bootstrap history.md при нуле документов в доске.

import crypto from 'crypto';
import { getSupabaseClient, checkAndDecrementQuota, logAgentEvent } from '../../shared/mcpAuth';
import { requireAgentWorkerId, keyOwnerFromContext } from '../../shared/agentTaskAccess';
import { DomainError, invalidParams, internalError } from '../../shared/errors';
import { lintDocument } from '../../shared/docKnowledge';
import {
  editMarkdownSection,
  MAX_HEADING_LENGTH,
  RECOMMENDED_SECTION_CHARS,
  SECTION_WARN_CHARS,
} from '../../shared/docSectionEdit';
import type {
  UpdateDocSectionParams,
  UpdateDocSectionResult,
  DomainResult,
} from '../../shared/types';

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_FILES = 20;
const HISTORY_FILENAME = 'history.md';
const HISTORY_TITLE = 'История доски';
const HISTORY_DESCRIPTION = 'Краткая летопись решений и значимых итогов по задачам доски';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;

interface DocSettingsRow {
  doc_kb_config?: Record<string, unknown> | null;
  workspace_context?: string | null;
}

interface WorkspaceDocRow {
  id: string;
  filename: string;
  size_bytes: number;
}

interface TargetDocRow {
  id: string;
  filename: string;
  file_type: string | null;
  size_bytes: number;
  checksum: string;
  status: string;
  storage_path: string | null;
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function secretGuardMode(): 'block' | 'warn' {
  const raw = (process.env.DOC_SECRET_GUARD_MODE || 'block').toLowerCase();
  return raw === 'warn' ? 'warn' : 'block';
}

function numberLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function buildInitialHistoryDoc(workspaceContext: unknown): string {
  const lines = [
    '---',
    'title: ' + HISTORY_TITLE,
    'description: ' + HISTORY_DESCRIPTION,
    'type: history',
    'tags: [history]',
    '---',
    '',
    '# ' + HISTORY_TITLE,
  ];
  const context = typeof workspaceContext === 'string' ? workspaceContext.replace(/\r\n/g, '\n').trim() : '';
  if (context) {
    const safe = context
      .split('\n')
      .map((line) => (/^#{1,6}\s+/.test(line) ? line.replace(/^#+\s+/, '') : line))
      .join('\n');
    lines.push('', '## Контекст доски', '', safe);
  }
  return lines.join('\n') + '\n';
}

function mapEditError(err: { code: string; message: string }): never {
  if (err.code === 'heading_not_found') {
    throw new DomainError(404, 'heading_not_found', err.message);
  }
  if (err.code === 'ambiguous_heading') {
    throw new DomainError(409, 'ambiguous_heading', err.message);
  }
  throw invalidParams(err.message);
}

async function removeStorageObject(
  supabase: ReturnType<typeof getSupabaseClient>,
  path: string,
): Promise<void> {
  try {
    await supabase.storage.from('documents').remove([path]);
  } catch (err) {
    console.warn('updateDocSection: storage cleanup failed:', path, err);
  }
}

function triggerDocProcess(workspaceId: string): void {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  // P1-6: doc-process принимает только Bearer background_worker_secret; без env
  // не вызываем напрямую — очередь заберёт cron doc-process-tick (≤2 мин).
  const backgroundSecret = process.env.BACKGROUND_WORKER_SECRET || '';
  if (!supabaseUrl || !backgroundSecret) return;
  void fetch(supabaseUrl + '/functions/v1/doc-process', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + backgroundSecret,
      'X-Client-Info': 'onitask-mcp-kb',
    },
    body: JSON.stringify({ workspace_id: workspaceId }),
  }).catch((err) => {
    console.error('updateDocSection: doc-process trigger failed (non-fatal, cron picks queue)', err);
  });
}

export async function updateDocSection(
  params: UpdateDocSectionParams,
): Promise<DomainResult<UpdateDocSectionResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  const headingRaw = typeof params.heading === 'string' ? params.heading.trim() : '';
  if (!headingRaw || headingRaw.length > MAX_HEADING_LENGTH) {
    throw invalidParams('heading must be a non-empty single-line string, at most ' + MAX_HEADING_LENGTH + ' characters.');
  }
  if (params.mode !== 'append' && params.mode !== 'replace') {
    throw invalidParams('mode must be append or replace.');
  }
  if (typeof params.content !== 'string' || !params.content.trim()) {
    throw invalidParams('content must not be empty.');
  }

  const owner = keyOwnerFromContext(key);
  if (!owner || !owner.workerId) {
    throw new DomainError(403, 'forbidden', 'API key has no active human owner; KB mutations are disabled.');
  }
  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);

  const hasDocId = params.document_id !== undefined && params.document_id !== null;
  let documentIdInput = '';
  let expectedChecksum = '';
  if (hasDocId) {
    if (typeof params.document_id !== 'string' || !UUID_RE.test(params.document_id.trim())) {
      throw invalidParams('document_id must be a document UUID.');
    }
    documentIdInput = params.document_id.trim();
    if (typeof params.expected_checksum !== 'string' || !SHA256_RE.test(params.expected_checksum.trim())) {
      throw invalidParams('expected_checksum (SHA-256 from get_doc) is required when document_id is provided.');
    }
    expectedChecksum = params.expected_checksum.trim().toLowerCase();
  }

  const { data: settingsData, error: settingsError } = await supabase
    .from('workspace_settings')
    .select('doc_kb_config, workspace_context')
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (settingsError) {
    console.error('updateDocSection: settings load error:', settingsError);
    throw internalError('Failed to load workspace settings.');
  }
  const settings = (settingsData ?? null) as DocSettingsRow | null;
  const cfg = (settings?.doc_kb_config ?? {}) as Record<string, unknown>;
  const maxFileBytes = numberLimit(cfg.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
  const maxTotalBytes = numberLimit(cfg.max_total_bytes, DEFAULT_MAX_TOTAL_BYTES);
  const maxFiles = numberLimit(cfg.max_files, DEFAULT_MAX_FILES);

  let currentRaw = '';
  let doc: TargetDocRow | null = null;
  let oldChecksum = '';
  let oldSize = 0;
  let oldPath: string | null = null;
  let docsList: WorkspaceDocRow[] = [];

  if (hasDocId) {
    const { data: docData, error: docError } = await supabase
      .from('workspace_documents')
      .select('id, filename, file_type, size_bytes, checksum, status, storage_path')
      .eq('id', documentIdInput)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (docError) {
      console.error('updateDocSection: document load error:', docError);
      throw internalError('Failed to load document.');
    }
    if (!docData) throw new DomainError(404, 'document_not_found', 'Document not found.');
    doc = docData as TargetDocRow;
    if (doc.status !== 'ready') {
      throw new DomainError(409, 'document_not_ready', 'Document is not ready (status: ' + doc.status + ').');
    }
    if (doc.file_type !== 'markdown') {
      throw new DomainError(400, 'unsupported_document_type', 'Only markdown (.md) documents support section updates.');
    }
    if (!doc.storage_path) throw internalError('Document has no storage_path.');
    if (String(doc.checksum ?? '') !== expectedChecksum) {
      throw new DomainError(409, 'version_conflict', 'Document changed (checksum mismatch). Call get_doc again for the current checksum.');
    }

    const { data: fileData, error: downloadError } = await supabase.storage
      .from('documents')
      .download(doc.storage_path);
    if (downloadError || !fileData) {
      console.error('updateDocSection: storage download error:', downloadError);
      throw internalError('Failed to download document.');
    }
    try {
      currentRaw = await fileData.text();
    } catch (err) {
      console.error('updateDocSection: document read error:', err);
      throw internalError('Failed to read document.');
    }
    if (sha256Hex(new TextEncoder().encode(currentRaw)) !== expectedChecksum) {
      throw new DomainError(409, 'version_conflict', 'Document content no longer matches expected_checksum. Call get_doc again.');
    }
    oldChecksum = expectedChecksum;
    oldSize = Number(doc.size_bytes ?? 0);
    oldPath = doc.storage_path;

    const { data: docsRows, error: docsError } = await supabase
      .from('workspace_documents')
      .select('id, filename, size_bytes')
      .eq('workspace_id', workspaceId);
    if (docsError) {
      console.error('updateDocSection: workspace documents load error:', docsError);
      throw internalError('Failed to load workspace documents.');
    }
    docsList = (docsRows ?? []) as WorkspaceDocRow[];
  } else {
    const historyDocId = typeof cfg.history_doc_id === 'string' ? cfg.history_doc_id.trim() : '';
    if (historyDocId) {
      throw new DomainError(
        409,
        'history_doc_disabled',
        'Board history document was already created or removed; ask a human to restore it or provide an existing document_id.'
      );
    }
    if (maxFiles < 1) {
      throw new DomainError(400, 'max_files_limit_reached', 'Workspace document limit is 0.');
    }
    const { data: docsRows, error: docsError } = await supabase
      .from('workspace_documents')
      .select('id, filename, size_bytes')
      .eq('workspace_id', workspaceId);
    if (docsError) {
      console.error('updateDocSection: workspace documents load error:', docsError);
      throw internalError('Failed to load workspace documents.');
    }
    docsList = (docsRows ?? []) as WorkspaceDocRow[];
    if (docsList.length > 0) {
      throw new DomainError(
        400,
        'document_id_required',
        'Workspace already has documents; pass document_id from search_docs/get_doc instead of creating history.'
      );
    }
    currentRaw = buildInitialHistoryDoc(settings?.workspace_context);
  }

  const edit = editMarkdownSection(currentRaw, {
    heading: headingRaw,
    mode: params.mode,
    content: params.content,
  });
  if (!edit.ok) mapEditError(edit);

  const headingOut = edit.headingPath.join(' > ');
  const warnings: string[] = [];
  if (edit.sectionChars > SECTION_WARN_CHARS) warnings.push('section_exceeds_recommended_size');

  const filenameForLint = doc ? doc.filename : HISTORY_FILENAME;

  if (hasDocId && doc && !edit.changed) {
    return {
      success: true,
      document_id: doc.id,
      heading: headingOut,
      mode: params.mode,
      changed: false,
      chars_added: 0,
      doc_bytes: oldSize,
      section_chars: edit.sectionChars,
      checksum: oldChecksum,
      status: 'ready',
      created_document: false,
      warnings,
    };
  }

  const newBytes = new TextEncoder().encode(edit.raw);
  const newSize = newBytes.length;
  const newChecksum = sha256Hex(newBytes);

  const knownDocNames = docsList.map((row) => String(row.filename ?? ''));
  let taskPrefix: string | null = null;
  try {
    const { data: wsData } = await supabase
      .from('workspaces')
      .select('task_prefix')
      .eq('id', workspaceId)
      .maybeSingle();
    if (wsData && typeof (wsData as { task_prefix?: unknown }).task_prefix === 'string') {
      taskPrefix = (wsData as { task_prefix: string }).task_prefix;
    }
  } catch (err) {
    console.warn('updateDocSection: task_prefix load failed (non-fatal):', err);
  }

  const lint = lintDocument({
    filename: filenameForLint,
    raw: edit.raw,
    knownDocNames,
    taskPrefix,
  });
  if (!lint.parsed.body.trim()) {
    throw invalidParams('Document body must not be empty after update.');
  }
  const hasSecret = lint.findings.some((finding) => finding.code === 'secret_detected');
  if (secretGuardMode() !== 'warn' && hasSecret) {
    throw new DomainError(422, 'secret_detected', 'Document update blocked: secrets detected. Remove secrets and retry.');
  }

  if (newSize > maxFileBytes) {
    throw new DomainError(
      400,
      'max_file_size_exceeded',
      'Updated document would be ' + newSize + ' bytes; max_file_bytes is ' + maxFileBytes + '.'
    );
  }
  const totalBefore = docsList.reduce((sum, row) => sum + Number(row.size_bytes ?? 0), 0);
  const totalAfter = totalBefore - oldSize + newSize;
  if (totalAfter > maxTotalBytes) {
    throw new DomainError(
      400,
      'max_total_size_exceeded',
      'Workspace documents total would be ' + totalAfter + ' bytes; max_total_bytes is ' + maxTotalBytes + '.'
    );
  }

  await checkAndDecrementQuota(workspaceId, agentName, 'board');

  const newPath = workspaceId + '/' + crypto.randomUUID() + '.md';
  const { error: uploadError } = await supabase.storage
    .from('documents')
    .upload(newPath, newBytes, { contentType: 'text/markdown', upsert: false });
  if (uploadError) {
    console.error('updateDocSection: storage upload error:', uploadError);
    throw internalError('Failed to store updated document.');
  }

  let documentId = '';
  const createdDocument = !hasDocId;

  if (hasDocId && doc) {
    const { data: updated, error: updateError } = await supabase
      .from('workspace_documents')
      .update({
        storage_path: newPath,
        checksum: newChecksum,
        size_bytes: newSize,
        status: 'processing',
        error_code: null,
      })
      .eq('id', doc.id)
      .eq('workspace_id', workspaceId)
      .eq('status', 'ready')
      .eq('checksum', expectedChecksum)
      .select('id')
      .maybeSingle();
    if (updateError) {
      await removeStorageObject(supabase, newPath);
      if ((updateError as { code?: string }).code === '23505') {
        throw new DomainError(409, 'duplicate_document_content', 'Updated content matches another document in this workspace.');
      }
      console.error('updateDocSection: document update error:', updateError);
      throw internalError('Failed to update document.');
    }
    if (!updated) {
      await removeStorageObject(supabase, newPath);
      throw new DomainError(409, 'version_conflict', 'Document changed concurrently; call get_doc again.');
    }
    documentId = doc.id;
  } else {
    const { data: rpcData, error: rpcError } = await supabase.rpc('create_board_history_document', {
      p_workspace_id: workspaceId,
      p_uploaded_by: agentWorkerId,
      p_filename: HISTORY_FILENAME,
      p_size_bytes: newSize,
      p_checksum: newChecksum,
      p_storage_path: newPath,
    });
    if (rpcError) {
      await removeStorageObject(supabase, newPath);
      const message = String(rpcError.message ?? '');
      if (message.includes('workspace_documents_exist')) {
        throw new DomainError(400, 'document_id_required', 'Workspace already has documents; pass document_id instead.');
      }
      if (message.includes('history_doc_disabled')) {
        throw new DomainError(409, 'history_doc_disabled', 'Board history document was already created or removed; ask a human.');
      }
      console.error('updateDocSection: history bootstrap RPC error:', rpcError);
      throw internalError('Failed to create board history document.');
    }
    documentId = typeof rpcData === 'string' ? rpcData : Array.isArray(rpcData) ? String(rpcData[0] ?? '') : String(rpcData ?? '');
    if (!documentId) {
      await removeStorageObject(supabase, newPath);
      throw internalError('Failed to create board history document.');
    }
  }

  const { data: queueRow, error: queueError } = await supabase
    .from('enrichment_queue')
    .insert({
      workspace_id: workspaceId,
      type: 'doc_process',
      payload: {
        document_id: documentId,
        storage_path: newPath,
        filename: hasDocId && doc ? doc.filename : HISTORY_FILENAME,
      },
      status: 'pending',
    })
    .select('id')
    .single();
  if (queueError || !queueRow) {
    console.error('updateDocSection: queue insert error:', queueError);
    await supabase
      .from('workspace_documents')
      .update({ status: 'failed', error_code: 'queue_failed' })
      .eq('id', documentId)
      .eq('workspace_id', workspaceId);
    await removeStorageObject(supabase, newPath);
    throw internalError('Failed to enqueue document processing.');
  }

  if (hasDocId && oldPath && oldPath !== newPath) {
    await removeStorageObject(supabase, oldPath);
  }

  triggerDocProcess(workspaceId);

  await logAgentEvent(
    workspaceId,
    agentName,
    'update_doc_section',
    null,
    'Updated KB section: ' + headingOut + ' (' + filenameForLint + ')',
    {
      document_id: documentId,
      filename: filenameForLint,
      heading: headingOut,
      mode: params.mode,
      chars_added: edit.charsAdded,
      created_document: createdDocument,
      checksum_before: oldChecksum || null,
      checksum_after: newChecksum,
      size_bytes: newSize,
      queue_job_id: (queueRow as { id: string }).id,
    },
    null
  );

  return {
    success: true,
    document_id: documentId,
    heading: headingOut,
    mode: params.mode,
    changed: edit.changed,
    chars_added: edit.charsAdded,
    doc_bytes: newSize,
    section_chars: edit.sectionChars,
    checksum: newChecksum,
    status: 'processing',
    created_document: createdDocument,
    warnings,
  };
}
