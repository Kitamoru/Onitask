// lib/domain/agent/getDoc.ts
// MCP tool get_doc. Read-only, no quota.
// Возвращает метаданные документа workspace и его чанки по порядку с
// курсорной пагинацией и ограничением объёма текста в одном ответе.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { DomainError, internalError, invalidParams } from '../../shared/errors';
import type { AgentRequestContext } from '../../shared/mcpAuth';

const MAX_CHUNKS_PER_CALL = 10;
const DEFAULT_CHUNKS_PER_CALL = 4;
const MAX_RESPONSE_CHARS = 8000;

export interface GetDocParams {
  key: AgentRequestContext;
  agentName?: string;
  document_id: string;
  cursor?: string;
  limit?: number;
}

export interface GetDocChunk {
  chunk_id: string;
  chunk_index: number;
  section: string;
  content: string;
}

export interface GetDocResult {
  success: true;
  document: {
    id: string;
    filename: string;
    title: string;
    description: string | null;
    doc_type: string | null;
    tags: string[];
    size_bytes: number;
    checksum: string;
  };
  chunks: GetDocChunk[];
  total_chunks: number;
  truncated: boolean;
  next_cursor: string | null;
}

function parseOffset(cursor: unknown): number {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  if (typeof cursor !== 'string' || !/^\d+$/.test(cursor)) {
    throw invalidParams('cursor must be a non-negative integer string.');
  }
  const value = Number(cursor);
  if (!Number.isSafeInteger(value)) {
    throw invalidParams('cursor is out of range.');
  }
  return value;
}

function parseLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_CHUNKS_PER_CALL;
  const value = Math.floor(Number(raw));
  if (!Number.isFinite(value)) return DEFAULT_CHUNKS_PER_CALL;
  return Math.max(1, Math.min(MAX_CHUNKS_PER_CALL, value));
}

function chunkSection(metaHeaders: unknown): string {
  if (!metaHeaders || typeof metaHeaders !== 'object') return '';
  const meta = metaHeaders as Record<string, unknown>;
  for (const key of ['section', 'heading_path', 'h2', 'h1']) {
    const value = meta[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export async function getDoc(params: GetDocParams): Promise<GetDocResult> {
  const supabase = getSupabaseClient() as any;
  const workspaceId = params.key.workspaceId;
  const offset = parseOffset(params.cursor);
  const limit = parseLimit(params.limit);

  const { data: doc, error: docError } = await supabase
    .from('workspace_documents')
    .select('id, filename, title, description, doc_type, tags, status, chunk_count, error_code, size_bytes, checksum')
    .eq('id', params.document_id)
    .eq('workspace_id', workspaceId)
    .maybeSingle();

  if (docError) throw internalError('Failed to load document.');
  if (!doc) {
    throw new DomainError(404, 'document_not_found', 'Document not found.');
  }
  if (doc.status !== 'ready') {
    const reason = doc.error_code ? `, reason: ${doc.error_code}` : '';
    throw new DomainError(
      409,
      'document_not_ready',
      `Document is not ready (status: ${doc.status ?? 'unknown'}${reason}).`,
    );
  }

  const { data: chunkRows, error: chunksError } = await supabase
    .from('workspace_doc_chunks')
    .select('id, chunk_index, content, meta_headers')
    .eq('document_id', params.document_id)
    .eq('workspace_id', workspaceId)
    .order('chunk_index', { ascending: true })
    .range(offset, offset + limit);

  if (chunksError) throw internalError('Failed to load document chunks.');

  const fetched = ((chunkRows ?? []) as Array<Record<string, unknown>>);
  const hasMoreRows = fetched.length > limit;
  const pageRows = fetched.slice(0, limit);

  const chunks: GetDocChunk[] = [];
  let chars = 0;
  for (const row of pageRows) {
    const content = String(row.content ?? '');
    if (chunks.length > 0 && chars + content.length > MAX_RESPONSE_CHARS) break;
    chunks.push({
      chunk_id: String(row.id ?? ''),
      chunk_index: Number(row.chunk_index ?? 0),
      section: chunkSection(row.meta_headers),
      content,
    });
    chars += content.length;
  }

  const truncatedByChars = chunks.length < pageRows.length;
  const truncated = hasMoreRows || truncatedByChars;
  const totalChunks = typeof doc.chunk_count === 'number' ? doc.chunk_count : 0;

  return {
    success: true,
    document: {
      id: String(doc.id),
      filename: String(doc.filename ?? ''),
      title: String(doc.title ?? doc.filename ?? ''),
      description: typeof doc.description === 'string' ? doc.description : null,
      doc_type: typeof doc.doc_type === 'string' ? doc.doc_type : null,
      tags: Array.isArray(doc.tags) ? doc.tags.map((tag: unknown) => String(tag)) : [],
      size_bytes: typeof doc.size_bytes === 'number' ? doc.size_bytes : Number(doc.size_bytes ?? 0),
      checksum: typeof doc.checksum === 'string' ? doc.checksum : String(doc.checksum ?? ''),
    },
    chunks,
    total_chunks: totalChunks,
    truncated,
    next_cursor: truncated ? String(offset + chunks.length) : null,
  };
}
