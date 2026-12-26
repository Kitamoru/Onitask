// Подсказка про агентный сценарий (MCP) в листе «Импорт и экспорт».
// Это текстовый детектор UI-контента; поведение MCP-инструментов проверяется
// их собственными тестами (tests/api/mcp, tests/lib/agent*).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

describe('TasksImportExportSheet: подсказка про агента по MCP', () => {
  const sheet = read('src/components/settings/TasksImportExportSheet.tsx');

  it('называет реальные MCP-инструменты и ограничение create_task', () => {
    expect(sheet).toContain('Можно поручить агенту');
    expect(sheet).toContain('get_tasks_by_column');
    expect(sheet).toContain('create_task');
    expect(sheet).toContain('до 50 задач в минуту на агента');
    expect(sheet).toContain('CSV/JSON');
    expect(sheet).not.toContain('Закрыть');
  });

  it('кнопка входа в лист остаётся в настройках под «Мои коллеги»', () => {
    const settings = read('src/app/settings/page.tsx');
    expect(settings).toContain('label="Импорт и экспорт"');
    expect(settings.indexOf('label="Мои коллеги"')).toBeLessThan(
      settings.indexOf('label="Импорт и экспорт"'),
    );
  });
});
