// lib/shared/taskFields.ts
// Произвольные поля задачи в листинге (MCP §4.1/§4.2).
//
// Зачем. Листинг отдаёт фиксированный набор (id, title, column, …), а
// description приходилось включать отдельным флагом p_include_description в
// RPC. Набор полей был закрыт одним элементом: чтобы увидеть priority или
// deadline, агент обязан был звать get_task_context на каждую задачу.
//
// Как устроено. Базовый набор приходит из RPC (agent_list_tasks_by_column /
// agent_find_tasks) — он не меняется. Запрошенные поля догружаются ОДНИМ
// запросом на страницу: select id, <поля> from tasks where id in (…).
// Это не N+1: один запрос на всю страницу, до 200 id.
//
// Что НЕ поддерживается: имена исполнителей и любые вычисляемые поля —
// это JOIN и отдельная работа; здесь только колонки таблицы tasks.

import { invalidParams } from './errors';

/**
 * Белый список полей, которые можно запросить через fields.
 * Имя поля в ответе совпадает с колонкой в tasks.
 */
export const SUPPORTED_LIST_FIELDS = [
  'description',
  'priority',
  'deadline',
  'tags',
  'complexity',
  'created_at',
  'updated_at',
  'needs_human',
] as const;

export type ListField = (typeof SUPPORTED_LIST_FIELDS)[number];

/**
 * Проверка и нормализация аргумента fields.
 *
 * Неизвестное поле — отказ (400 invalid_params), а не молчаливый ответ без
 * поля: агент решил бы, что у задачи нет описания или дедлайна.
 */
export function parseListFields(raw: unknown): ListField[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw invalidParams('fields must be an array of strings.');
  }
  const out: ListField[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') {
      throw invalidParams('fields must be an array of strings.');
    }
    if (!SUPPORTED_LIST_FIELDS.includes(value as ListField)) {
      throw invalidParams(
        `Unsupported field '${value}'. Supported fields: ${SUPPORTED_LIST_FIELDS.join(', ')}.`,
      );
    }
    if (!out.includes(value as ListField)) out.push(value as ListField);
  }
  return out;
}

/** Колонки для SELECT по набору полей (id нужен для слияния со списком). */
export function listFieldsSelect(fields: ListField[]): string {
  return ['id', ...fields].join(', ');
}
