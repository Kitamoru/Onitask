/**
 * taskCsv — экспорт/импорт задач: CSV-сериализация и валидация строк импорта.
 *
 * Чистые функции без БД/Next — тестируются в node-env. Формат CSV: RFC 4180,
 * разделитель ',', кавычки удваиваются, переводы строк внутри поля допустимы.
 */
import { normalizeTaskTags } from './taskTags';

export const TASK_EXPORT_HEADERS = [
  'id',
  'full_id',
  'title',
  'description',
  'column',
  'priority',
  'deadline',
  'tags',
  'assignee_id',
  'assignee_name',
  'created_by_name',
  'reviewer_name',
  'sprint_id',
  'sprint_name',
  'parent_task_id',
  'created_at',
  'updated_at',
] as const;

export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export function toCsv(rows: Array<Array<unknown>>): string {
  return rows.map((row) => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';
}

export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMNS = ['backlog', 'in_progress', 'review', 'done'];
const PRIORITIES = ['low', 'medium', 'high', 'critical'];

export interface ImportTaskNormalized {
  title: string;
  description: string | null;
  column: string;
  priority: string;
  deadline: string | null;
  tags: string[];
  assignee_id: string | null;
  assignee_name: string | null;
  sprint_id: string | null;
  sprint_name: string | null;
}

export type ValidateImportRowResult =
  | { ok: true; value: ImportTaskNormalized }
  | { ok: false; error: string };

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function uuidOrNull(value: unknown): string | null {
  const s = str(value);
  return s && UUID_RE.test(s) ? s.toLowerCase() : null;
}

export function validateImportRow(raw: Record<string, unknown>): ValidateImportRowResult {
  const title = str(raw.title);
  if (!title) return { ok: false, error: 'Поле title обязательно' };
  if (title.length > 500) return { ok: false, error: 'title длиннее 500 символов' };

  const columnRaw = str(raw.column) || 'backlog';
  if (!COLUMNS.includes(columnRaw)) {
    return { ok: false, error: `Недопустимая колонка: ${columnRaw}` };
  }

  const priorityRaw = str(raw.priority) || 'medium';
  if (!PRIORITIES.includes(priorityRaw)) {
    return { ok: false, error: `Недопустимый приоритет: ${priorityRaw}` };
  }

  let deadline: string | null = null;
  if (raw.deadline !== undefined && raw.deadline !== null && str(raw.deadline) !== '') {
    const ts = Date.parse(str(raw.deadline));
    if (Number.isNaN(ts)) {
      return { ok: false, error: `Некорректный дедлайн: ${str(raw.deadline)}` };
    }
    deadline = new Date(ts).toISOString();
  }

  let rawTags: unknown = raw.tags;
  if (typeof rawTags === 'string') {
    rawTags = rawTags
      .split(/[;|,]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  const tags = normalizeTaskTags(rawTags);

  const description = str(raw.description) ? str(raw.description) : null;

  return {
    ok: true,
    value: {
      title,
      description,
      column: columnRaw,
      priority: priorityRaw,
      deadline,
      tags,
      assignee_id: uuidOrNull(raw.assignee_id),
      assignee_name: str(raw.assignee_name) || null,
      sprint_id: uuidOrNull(raw.sprint_id),
      sprint_name: str(raw.sprint_name) || null,
    },
  };
}
