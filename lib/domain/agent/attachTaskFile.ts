// lib/domain/agent/attachTaskFile.ts
// attach_task_file — агент прикрепляет md/csv/txt к задаче (ONIT-112).
// Использует существующий канал task_attachments + Storage (source='mcp').

import { getSupabaseClient, checkAndDecrementQuota, logAgentEvent } from '../../shared/mcpAuth';
import {
  loadAgentTask,
  loadAgentTaskParent,
  requireAgentWorkerId,
  assertAgentCanEdit,
  keyOwnerFromContext,
} from '../../shared/agentTaskAccess';
import {
  extensionOf,
  sanitizeAttachmentFilename,
  uploadAttachmentToStorage,
  MAX_ATTACHMENTS_PER_TASK,
} from '../../shared/attachments';
import { DomainError, invalidParams, internalError } from '../../shared/errors';
import type {
  AttachTaskFileParams,
  AttachTaskFileResult,
  DomainResult,
} from '../../shared/types';

export const MAX_AGENT_TEXT_ATTACHMENT_BYTES = 512 * 1024;
const ALLOWED_TEXT_EXTENSIONS = new Set(['md', 'csv', 'txt']);

export async function attachTaskFile(
  params: AttachTaskFileParams,
): Promise<DomainResult<AttachTaskFileResult>> {
  const { key, agentName } = params;
  const workspaceId = key.workspaceId;
  const supabase = getSupabaseClient();

  if (!params.task_id || typeof params.task_id !== 'string') {
    throw invalidParams('task_id is required.');
  }
  if (typeof params.filename !== 'string' || typeof params.content !== 'string') {
    throw invalidParams('filename and content are required strings.');
  }

  const rawFilename = params.filename.trim();
  if (!rawFilename) throw invalidParams('filename must not be empty.');
  const filename = sanitizeAttachmentFilename(rawFilename);
  const ext = extensionOf(filename);
  if (!ALLOWED_TEXT_EXTENSIONS.has(ext)) {
    throw invalidParams('filename must have .md, .csv or .txt extension.');
  }

  const content = params.content;
  if (!content.trim()) throw invalidParams('content must not be empty.');
  if (content.includes('\u0000')) {
    throw invalidParams('content must not contain NUL bytes.');
  }
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > MAX_AGENT_TEXT_ATTACHMENT_BYTES) {
    throw invalidParams(
      'content must be at most ' + MAX_AGENT_TEXT_ATTACHMENT_BYTES + ' bytes (UTF-8).'
    );
  }

  const task = await loadAgentTask(workspaceId, params.task_id);
  const agentWorkerId = await requireAgentWorkerId(agentName, workspaceId);
  const parent = await loadAgentTaskParent(workspaceId, task.parent_task_id);
  assertAgentCanEdit(task, parent, agentWorkerId, keyOwnerFromContext(key));

  const { data: existing, error: existingError } = await supabase
    .from('task_attachments')
    .select('id, filename')
    .eq('task_id', task.id);
  if (existingError) {
    console.error('attachTaskFile: load existing error:', existingError);
    throw internalError('Failed to load task attachments.');
  }
  const existingRows = (existing ?? []) as Array<{ id: string; filename: string }>;
  if (existingRows.length >= MAX_ATTACHMENTS_PER_TASK) {
    throw new DomainError(
      400,
      'max_files_limit_reached',
      'Task already has the maximum of ' + MAX_ATTACHMENTS_PER_TASK + ' attachments.'
    );
  }
  const lowerName = filename.toLowerCase();
  if (existingRows.some((row) => String(row.filename ?? '').toLowerCase() === lowerName)) {
    throw new DomainError(
      409,
      'attachment_filename_exists',
      'Task already has an attachment named "' + filename + '".'
    );
  }

  await checkAndDecrementQuota(workspaceId, agentName, 'board');

  let meta;
  try {
    meta = await uploadAttachmentToStorage({
      supabase,
      workspaceId,
      taskId: task.id,
      filename,
      contentBase64: Buffer.from(content, 'utf8').toString('base64'),
      source: 'mcp',
      authorType: 'agent',
      uploadedBy: agentWorkerId,
    });
  } catch (err) {
    console.error('attachTaskFile: upload failed:', err);
    throw internalError('Failed to attach file.');
  }

  const { data: row, error: rowError } = await supabase
    .from('task_attachments')
    .select('id, created_at')
    .eq('task_id', task.id)
    .eq('storage_path', meta.storage_path)
    .maybeSingle();
  if (rowError || !row) {
    console.error('attachTaskFile: manifest lookup error:', rowError);
    throw internalError('Failed to register attachment.');
  }
  const attachmentRow = row as { id: string; created_at: string };

  await logAgentEvent(
    workspaceId,
    agentName,
    'attach_task_file',
    task.id,
    'Attached file: ' + filename,
    {
      attachment_id: attachmentRow.id,
      filename,
      mime_type: meta.mime_type,
      size_bytes: meta.size_bytes,
    },
    null
  );

  return {
    success: true,
    attachment: {
      id: attachmentRow.id,
      task_id: task.id,
      filename,
      mime_type: meta.mime_type,
      size_bytes: meta.size_bytes,
      source: 'mcp',
      author_type: 'agent',
      created_at: attachmentRow.created_at,
    },
  };
}
