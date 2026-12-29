// 207: контракт фильтрации агентских событий в get_task_feed.
// ВНИМАНИЕ: это текстовые проверки-детекторы (SQL-миграции в unit-тестах не
// исполняются). Поведение RPC проверяется вживую по БД после применения
// миграции: SELECT ... FROM public.get_task_feed(...) на задаче с прогоном.
// Здесь — защита от случайного возврата шумных инструментов в allowlist
// и от расхождения allowlist с agent_events_tool_check (206).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

function extractSqlArrayLiterals(sql: string, anchor: RegExp): string[] {
  const match = sql.match(anchor);
  if (!match) throw new Error('array literal not found for ' + anchor);
  return Array.from(match[1].matchAll(/'([a-z_]+)'/g), (m) => m[1]);
}

describe('207_task_feed_filter_noise.sql', () => {
  const sql = read('supabase/migrations/207_task_feed_filter_noise.sql');
  const check206 = read('supabase/migrations/206_runtime_web_tools.sql');

  const allowed = extractSqlArrayLiterals(
    sql,
    /AND a\.tool = ANY \(ARRAY\[([\s\S]*?)\]::text\[\]\)/,
  );
  const knownTools = extractSqlArrayLiterals(
    check206,
    /CHECK \(tool = ANY \(ARRAY\[([\s\S]*?)\]::text\[\]\)\)/,
  );

  it('allowlist — непустое подмножество допустимых tool из agent_events_tool_check', () => {
    expect(allowed.length).toBeGreaterThan(10);
    expect(new Set(allowed).size).toBe(allowed.length);
    const known = new Set(knownTools);
    // опечатка в имени инструмента = событие никогда не попадёт в ленту
    expect(allowed.filter((t) => !known.has(t))).toEqual([]);
  });

  it('значимые действия агента остаются в ленте', () => {
    for (const tool of [
      'create_task',
      'update_task',
      'create_xlsx',
      'submit_result',
      'attach_task_file',
      'update_doc_section',
      'escalate_task',
      'handoff_task',
      'add_relation',
    ]) {
      expect(allowed).toContain(tool);
    }
  });

  it('служебный шум и дубли durable-строк не попадают в ленту', () => {
    for (const tool of [
      'web_search',
      'web_fetch',
      'ops_lease',
      'ops_heartbeat',
      'ops_ack',
      'ops_nack',
      'ops_reaper',
      'ops_terminal',
      'agent_run_submitted',
      'agent_run_collected',
      'agent_run_failed',
      'agent_attachments_dropped',
      'get_tasks_by_column',
      'get_workspace_settings',
      'get_task_context',
      'get_agent_status',
      'add_comment',
      'move_task',
      'human_checkpoint_continue',
      'human_checkpoint_accept',
      'human_checkpoint_return',
      'human_checkpoint_stop',
      'human_unblock',
    ]) {
      expect(allowed).not.toContain(tool);
    }
  });

  it('сигнатура, mentions, права и search_path сохранены', () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.get_task_feed\(/);
    expect(sql).toContain("'mentions', COALESCE(to_jsonb(c.mentions), '[]'::jsonb)");
    expect(sql).toContain('REVOKE EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) FROM PUBLIC, anon;');
    expect(sql).toContain('GRANT  EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) TO authenticated, service_role;');
    expect(sql).toContain('ALTER FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) SET search_path = \'\';');
  });
});

describe('208_task_feed_tool_sequence.sql', () => {
  const sql = read('supabase/migrations/208_task_feed_tool_sequence.sql');
  const prev = read('supabase/migrations/207_task_feed_filter_noise.sql');
  const check206 = read('supabase/migrations/206_runtime_web_tools.sql');

  const allowed = extractSqlArrayLiterals(
    sql,
    /WHEN a\.tool = ANY \(ARRAY\[([\s\S]*?)\]::text\[\]\) THEN 'action'/,
  );
  const allowedPrev = extractSqlArrayLiterals(
    prev,
    /AND a\.tool = ANY \(ARRAY\[([\s\S]*?)\]::text\[\]\)/,
  );
  const knownTools = new Set(
    extractSqlArrayLiterals(
      check206,
      /CHECK \(tool = ANY \(ARRAY\[([\s\S]*?)\]::text\[\]\)\)/,
    ),
  );

  it('allowlist значимых действий совпадает с 207 и валиден по CHECK 206', () => {
    expect(new Set(allowed)).toEqual(new Set(allowedPrev));
    expect(allowed.filter((t) => !knownTools.has(t))).toEqual([]);
  });

  it('web_search/web_fetch отнесены к tool-серии, а не к действиям или шуму', () => {
    expect(sql).toContain("WHEN a.tool IN ('web_search', 'web_fetch') THEN 'tool'");
    expect(sql).toMatch(/ELSE 'hidden'/);
    expect(sql).toContain("'tool', 'tool_sequence'");
    // RLE: соседние одинаковые вызовы сворачиваются с множителем ×N
    expect(sql).toContain("THEN ' ×' || calls::text");
    expect(sql).toContain("' → ' ORDER BY first_rn");
    // Серия ограничена прогоном и разрывается значимым действием
    expect(sql).toMatch(/v\.rn - row_number\(\) OVER \(PARTITION BY v\.run_key ORDER BY v\.rn\) AS block_no/);
    expect(sql).toContain("lag(t.tool) OVER (");
  });

  it('сигнатура, mentions, права и search_path сохранены', () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.get_task_feed\(/);
    expect(sql).toContain("'mentions', COALESCE(to_jsonb(c.mentions), '[]'::jsonb)");
    expect(sql).toContain('REVOKE EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) FROM PUBLIC, anon;');
    expect(sql).toContain('GRANT  EXECUTE ON FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) TO authenticated, service_role;');
    expect(sql).toContain('ALTER FUNCTION public.get_task_feed(uuid, timestamptz, text, integer) SET search_path = \'\';');
  });
});
