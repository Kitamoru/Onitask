// 190: контракт миграции фильтров и UI тегов/фильтров (детекторы текста;
// поведение покрыто tests/lib/taskFilters.test.ts и tests/api/search/filters.test.ts).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

describe('190_task_filters.sql', () => {
  const sql = read('supabase/migrations/190_task_filters.sql');

  it('удаляет старую сигнатуру и создаёт 4-аргументную с p_filters', () => {
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.search_tasks_lexical(uuid[], text, integer);');
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.search_tasks_lexical\([\s\S]*?p_filters\s+jsonb\s+DEFAULT/);
    expect(sql).not.toContain('p_filters: {}');
  });

  it('реализует все фильтры и режим только фильтров', () => {
    for (const needle of [
      "v_filters->'assignee_ids'",
      "v_filters->>'unassigned'",
      "v_filters->'columns'",
      "v_filters->'priorities'",
      "v_filters->'tags'",
      "v_filters->>'tags_mode'",
      "v_filters->>'deadline_state'",
      "v_filters->>'deadline_from'",
      "v_filters->>'sprint_id'",
      't.tags @> v_tags',
      't.tags && v_tags',
      "v_deadline_state = 'overdue'",
      "WHEN NOT v_has_query THEN 'filter'",
      'idx_tasks_tags_gin',
    ]) {
      expect(sql).toContain(needle);
    }
  });

  it('гранты и search_path как у 177', () => {
    expect(sql).toContain('REVOKE EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer, jsonb) FROM PUBLIC, anon, authenticated;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.search_tasks_lexical(uuid[], text, integer, jsonb) TO service_role;');
    expect(sql).toContain("SET search_path TO 'public', 'extensions', 'pg_temp'");
  });
});

describe('UI: теги в карточке задачи и фильтры в поиске', () => {
  it('TaskViewEdit редактирует теги и шлёт их в create/patch', () => {
    const tv = read('src/components/flowboard/TaskViewEdit.tsx');
    expect(tv).toContain("import { addTaskTags, normalizeTaskTags } from '@core/taskTags';");
    expect(tv).toContain('<TagsSection tags={tags} isView={isView} onChange={setTags} />');
    expect(tv).toMatch(/patch: Parameters<typeof patchTask>\[1\] = \{[\s\S]*?tags,/);
    expect(tv).toMatch(/createTask\(\{[\s\S]*?tags,/);
  });

  it('TaskSearch: один инпут без панели фильтров, подсказка про имена/«мои»', () => {
    const ts = read('src/components/search/TaskSearch.tsx');
    expect(ts).toContain('placeholder="Найти: слова, смысл, имя коллеги или «мои»"');
    expect(ts).not.toContain('filtersOpen');
    expect(ts).not.toContain('activeFilterCount');
    expect(ts).not.toContain('updateFilters');
  });
});

describe('192_search_involved_worker_filter.sql + парсер', () => {
  const sql = read('supabase/migrations/192_search_involved_worker_filter.sql');

  it('добавляет involved_worker_ids и проверяет все четыре роли', () => {
    expect(sql).toContain('v_filters->\'involved_worker_ids\'');
    expect(sql).toContain('t.assigned_to = ANY (v_people)');
    expect(sql).toContain('t.created_by = ANY (v_people)');
    expect(sql).toContain('t.reviewer_id = ANY (v_people)');
    expect(sql).toContain('t.handoff_to = ANY (v_people)');
    expect(sql).toContain('cardinality(v_people) > 0');
  });

  it('route /api/search использует общий серверный поиск (tasksSearch)', () => {
    const route = read('src/app/api/search/route.ts');
    expect(route).toContain("from '@/lib/server/search/tasksSearch'");
    const helper = read('src/lib/server/search/tasksSearch.ts');
    expect(helper).toContain('parseSearchQuery(query, {');
    expect(helper).toContain('mergeTaskFilters(parsedFilters.filters, parsedQuery.filters)');
    expect(helper).toContain('p_query: effectiveQuery');
    expect(helper).toContain('p_filters: combinedFilters');
  });
});
