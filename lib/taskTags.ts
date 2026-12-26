/**
 * taskTags — нормализация тегов задач (UI-редактор и серверная валидация).
 */
export const MAX_TASK_TAGS = 20;
export const MAX_TASK_TAG_LENGTH = 32;

export function normalizeTaskTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.trim().replace(/^#+/, '').slice(0, MAX_TASK_TAG_LENGTH);
    if (!value) continue;
    if (out.some((existing) => existing.toLowerCase() === value.toLowerCase())) continue;
    out.push(value);
    if (out.length >= MAX_TASK_TAGS) break;
  }
  return out;
}

/** Добавляет ввод пользователя (можно несколько через запятую) к тегам. */
export function addTaskTags(current: string[], input: string): string[] {
  const parts = input.split(',').map((p) => p.trim()).filter(Boolean);
  return normalizeTaskTags([...current, ...parts]);
}
