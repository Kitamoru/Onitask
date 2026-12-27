// lib/domain/agent/searchDocs.ts
// MCP tool search_docs. Read-only, no quota.
// Ищет по чанкам документов workspace через RPC search_doc_chunks
// (FTS + trigram/fuzzy, слияние RRF), без вызова внешних эмбеддингов.

import { getSupabaseClient } from '../../shared/mcpAuth';
import { internalError } from '../../shared/errors';
import type { AgentRequestContext } from '../../shared/mcpAuth';
import {
  clampDocSearchLimit,
  makeDocSearchSnippet,
  mapDocSearchSource,
  type DocSearchSource,
} from '../../shared/docSearch';

export interface SearchDocsParams {
  key: AgentRequestContext;
  agentName?: string;
  query: string;
  limit?: number;
  document_id?: string;
}

export interface DocSearchItem {
  chunk_id: string;
  document_id: string;
  filename: string;
  title: string;
  section: string;
  snippet: string;
  score: number;
  source: DocSearchSource;
}

export interface SearchDocsResult {
  success: true;
  items: DocSearchItem[];
  total: number;
}

export async function searchDocs(params: SearchDocsParams): Promise<SearchDocsResult> {
  const query = String(params.query ?? '').trim();
  if (!query) {
    return { success: true, items: [], total: 0 };
  }

  const limit = clampDocSearchLimit(params.limit);
  const supabase = getSupabaseClient() as any;
  const { data, error } = await supabase.rpc('search_doc_chunks', {
    p_workspace_id: params.key.workspaceId,
    p_query: query,
    p_match_count: limit,
    p_query_embedding: null,
    p_min_similarity: 0.68,
    p_document_id: params.document_id ?? null,
  });

  if (error) {
    throw internalError('Failed to search documents.');
  }

  const items: DocSearchItem[] = ((data ?? []) as Array<Record<string, unknown>>)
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

  return { success: true, items, total: items.length };
}
