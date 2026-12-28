import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * ⚠️ СТАТИЧЕСКИЙ СТРАЖ, НЕ ДОКАЗАТЕЛЬСТВО ИСПОЛНЕНИЯ (AGENTS.md §5).
 *
 * Ошибка 42702 у search_doc_chunks проявлялась только при реальном вызове
 * функции в PostgreSQL: RETURNS TABLE объявляет выходные переменные PL/pgSQL,
 * и неявные ссылки на столбцы CTE внутри RETURN QUERY становились
 * неоднозначными. Проверка ниже лишь читает текст последней миграции с этой
 * функцией и не даёт потерять директиву #variable_conflict use_column при
 * будущей правке. Поведение подтверждено живым SQL-вызовом в прод-БД.
 */
const MIGRATIONS_DIR = join(process.cwd(), 'supabase', 'migrations');

function latestSearchDocChunksDefinition(): { file: string; sql: string } {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d+_.*\.sql$/.test(file))
    .sort();
  let found: { file: string; sql: string } | null = null;
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8').replace(/\r\n/g, '\n');
    if (/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.search_doc_chunks\s*\(/i.test(sql)) {
      found = { file, sql };
    }
  }
  if (!found) throw new Error('search_doc_chunks definition not found in migrations');
  return found;
}

describe('search_doc_chunks: защита от 42702 ambiguous column', () => {
  it('последняя миграция с функцией включает #variable_conflict use_column', () => {
    const { file, sql } = latestSearchDocChunksDefinition();
    const fnStart = sql.search(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.search_doc_chunks/i);
    const bodyStart = sql.indexOf('AS $$', fnStart);
    expect(bodyStart, file + ': не найден body функции').toBeGreaterThan(-1);
    const bodyEnd = sql.indexOf('$$;', bodyStart);
    const body = sql.slice(bodyStart, bodyEnd);
    expect(
      body,
      file + ': без use_column PL/pgSQL снова получит ambiguous column chunk_id',
    ).toMatch(/^\s*#variable_conflict\s+use_column\b/m);
  });
});
