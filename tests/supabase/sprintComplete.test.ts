// US-06: контракт миграции complete_sprint и подключения визарда в UI.
// Текстовые проверки-детекторы (SQL в unit-тестах не исполняется); поведение
// роута и парсера проверяется в tests/api/sprints/complete.test.ts и
// tests/lib/sprintComplete.test.ts.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

describe('189_sprint_complete.sql', () => {
  const sql = read('supabase/migrations/189_sprint_complete.sql');

  it('блокирует спринт, проверяет статус и переводит в completed', () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.complete_sprint\(/);
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain("v_sprint.status NOT IN ('planning', 'active')");
    expect(sql).toContain("SET status = 'completed'");
  });

  it('требует решение по каждой незакрытой задаче и применяет все три действия', () => {
    expect(sql).toContain('resolutions_mismatch:missing');
    expect(sql).toContain('resolutions_mismatch:extra');
    expect(sql).toContain("v_res.action = 'next_sprint'");
    expect(sql).toContain("ELSIF v_res.action = 'backlog'");
    expect(sql).toContain('SET sprint_id = NULL');
    expect(sql).toContain('"column" = \'backlog\'');
    expect(sql).toContain('DELETE FROM public.tasks');
    expect(sql).toContain("'next_sprint', 'backlog', 'delete'");
  });

  it('создаёт следующий спринт только при использовании и даёт права только service_role', () => {
    expect(sql).toContain('INSERT INTO public.sprints');
    expect(sql).toContain("invalid_new_sprint:unused");
    expect(sql).toContain('target_sprint_invalid');
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.complete_sprint[^;]*FROM PUBLIC, anon, authenticated/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.complete_sprint[^;]*TO service_role/);
  });
});

describe('UI: завершение спринта идёт через визард, а не DELETE', () => {
  const flow = read('src/components/flowboard/FlowBoard.tsx');
  const sheet = read('src/components/sprint/SprintViewSheet.tsx');

  it('FlowBoard открывает SprintCloseWizard вместо удаления спринта', () => {
    expect(flow).toContain("import { SprintCloseWizard } from '@/components/sprint/SprintCloseWizard';");
    expect(flow).toContain('<SprintCloseWizard');
    expect(flow).toContain('setCloseWizardOpen(true)');
    expect(flow).not.toMatch(/fetch\(\`\/api\/sprints\/\$\{sprint\.id\}\`[\s\S]{0,120}method: 'DELETE'/);
    expect(flow).toContain('canComplete={canCompleteSprint}');
  });

  it('кнопка скрывается без права и текст не пугает удалением', () => {
    expect(sheet).toContain("(status === 'active' || isActive) && canComplete");
    expect(sheet).not.toContain('Завершение удалит текущий спринт');
    expect(sheet).toContain('перенести в следующий спринт');
  });

  it('визард вызывает completeSprint и даёт три действия', () => {
    const wizard = read('src/components/sprint/SprintCloseWizard.tsx');
    expect(wizard).toContain('completeSprint(sprint.id, payload)');
    expect(wizard).toContain("value: 'next_sprint'");
    expect(wizard).toContain("value: 'backlog'");
    expect(wizard).toContain("value: 'delete'");
    expect(wizard).toContain('onCompleted()');
    expect(wizard).toContain('Все в следующий');
    expect(wizard).toContain('Все в бэклог');
    expect(wizard).not.toContain('Всем в следующий');
    expect(wizard).not.toContain('Всем в бэклог');
    expect(wizard).toContain('Название следующего спринта');
    expect(wizard).toContain('Цель следующего спринта');
    expect(wizard).not.toContain('Куда переносить задачи');
    expect(wizard).toContain('aria-label="Следующий спринт: куда переносить задачи"');
    expect(wizard).toContain('{planned.length > 0 && (');
    expect(wizard).toContain('Новый спринт: {nextDates.start} – {nextDates.end}');
    expect(wizard).toContain('name: nextSprintName.trim()');
    expect(wizard).toContain('goal: nextSprintGoal.trim()');
  });
});
