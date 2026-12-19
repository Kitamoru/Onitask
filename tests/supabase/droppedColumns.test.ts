import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';

/**
 * Миграция 181 удалила столбец public.task_enrichments.requested_at.
 *
 * Столбец был опорой идемпотентности обогащения в прежней спеке
 * (docs/onitask_Architecture_Master_.md §7.2: записать requested_at и
 * сравнить tasks.updated_at > requested_at). Фактическая реализация
 * (supabase/functions/enrich-task/index.ts:796) сравнивает время снапшота
 * (currentTask.updated_at > task.updated_at), поэтому requested_at не пишется
 * и не читается — колонка была мёртвой (миграция 181, коммит 6575987).
 *
 * ЧТО ЭТОТ ТЕСТ ДОКАЗЫВАЕТ, А ЧТО НЕТ (AGENTS.md §5):
 *
 *   ✅ ДОКАЗЫВАЕТ: ни один файл рантайма не обращается к столбцу по имени.
 *      Разбор через AST, а не регулярками по тексту: ищутся реальные
 *      идентификаторы и строковые литералы в рантайм-коде. Проверено мутацией:
 *      если вписать `requested_at` в payload upsert в enrich-task, тест падает.
 *      Это ловит регресс «кто-то снова начал писать в удалённый столбец».
 *
 *   ❌ НЕ ДОКАЗЫВАЕТ: что сама миграция 181 выполнена в БД. Это подтверждает
 *      только применение миграции в Production, а не этот файл. Настоящая
 *      гарантия — состояние БД (столбец отсутствует в pg_attribute) и
 *      отсутствие ошибок 42703 в логах контура обогащения.
 *
 *   Файл также НЕ проверяет, что столбец удалён: он не может — в тестовой
 *   среде БД нет. Для этого есть контрольный блок в самой миграции
 *      (шаг 3: столбец отсутствует, таблица на месте и читается).
 *
 * Проверка осмысленна только потому, что удаление состоялось: если миграция
 * 181 не применена, тест всё равно зелёный (в коде обращений нет).
 */

const ROOT = process.cwd();
const SCAN_DIRS = ['src', 'lib', 'supabase/functions'];

/** Столбцы, удалённые миграциями; обращаться к ним в рантайме нельзя. */
const REMOVED_COLUMNS: Record<string, string[]> = {
  task_enrichments: ['requested_at'],
};

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (/\.(ts|tsx)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

/** Все идентификаторы и строковые литералы в AST-файле. */
function collectReferences(file: string): { identifier: string; line: number }[] {
  const source = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out: { identifier: string; line: number }[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      out.push({ identifier: node.text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push({ identifier: node.text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

describe('Удалённые миграцией 181 столбцы не используются в рантайме', () => {
  for (const [table, columns] of Object.entries(REMOVED_COLUMNS)) {
    for (const column of columns) {
      it(`${table}.${column} не встречается в src/, lib/, supabase/functions/`, () => {
        const offenders: string[] = [];

        for (const dir of SCAN_DIRS) {
          const abs = join(ROOT, dir);
          for (const file of walk(abs)) {
            for (const ref of collectReferences(file)) {
              // Имя столбца само по себе или как часть составного имени
              // ('table.column' в строке). Проверяем и то, и другое.
              const exact = ref.identifier === column;
              const qualified = ref.identifier.includes(`${table}.${column}`);
              if (exact || qualified) {
                offenders.push(`${relative(ROOT, file)}:${ref.line} — ${ref.identifier}`);
              }
            }
          }
        }

        expect(offenders, `Обращения к удалённому столбцу ${table}.${column}:`).toEqual([]);
      });
    }
  }
});

describe('Миграция 181 присутствует и удаляет именно этот столбец', () => {
  const migration = readFileSync(
    join(ROOT, 'supabase', 'migrations', '181_drop_unused_requested_at.sql'),
    'utf8',
  );

  it('содержит DROP COLUMN для task_enrichments.requested_at', () => {
    // ⚠️ Текстовая проверка (AGENTS.md §5): подтверждает наличие намерения в
    // файле миграции, но НЕ доказывает, что миграция выполнена в БД.
    //
    // DROP выполняется динамически (EXECUTE 'ALTER TABLE ...'), а не статичным
    // оператором: таблицы может не быть вовсе, и статичный ALTER упал бы с
    // 42P01 вместо no-op. Поэтому регулярка ищет саму конструкцию DROP COLUMN
    // в любой форме, а не точное написание статичного оператора.
    expect(migration).toMatch(/DROP COLUMN IF EXISTS requested_at/);
    expect(migration).toMatch(/ALTER TABLE public\.task_enrichments DROP COLUMN IF EXISTS requested_at/);
  });

  it('оборачивает шаги в транзакцию (BEGIN/COMMIT) и перечитывает схему PostgREST', () => {
    // ⚠️ Текстовая проверка (AGENTS.md §5) — см. комментарий выше.
    //
    // Зачем: без BEGIN внутри файла раннер, выполняющий файл не в одной
    // транзакции (psql -f без --single-transaction), выполнил бы DROP и только
    // потом упал бы на fail-closed проверке — то есть удалил бы столбец до
    // того, как ошибка откатила бы изменения. NOTIFY pgrst нужен, чтобы
    // PostgREST перечитал схему: в его кэше ещё есть удалённый столбец.
    expect(migration).toMatch(/^BEGIN;/m);
    expect(migration).toMatch(/^COMMIT;/m);
    expect(migration).toMatch(/NOTIFY pgrst, 'reload schema'/);
  });

  it('имеет fail-closed проверку: непустой столбец отменяет удаление', () => {
    // ⚠️ Текстовая проверка (AGENTS.md §5) — см. комментарий выше.
    expect(migration).toMatch(/requested_at IS NOT NULL/);
    expect(migration).toMatch(/RAISE EXCEPTION/);
  });
});
