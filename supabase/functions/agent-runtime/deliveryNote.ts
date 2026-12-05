// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/deliveryNote.ts
// Читаемый фолбэк: файл просили, а он не доехал.
//
// До сих пор потеря файла была видна только в agent_runs и
// task_executions.metadata, которые никто не читает: миграция 137 писала
// диагностику «в стол», и человек видел карточку «работа выполнена» при нуле
// вложений. Теперь причина попадает туда же, где человек читает результат —
// в комментарий задачи (details).
//
// Модуль чистый (никаких Deno/сетевых API), поэтому покрыт тестом напрямую.

export interface DeliveryProblem {
  filename: string;
  reason: string;
}

export interface DeliveryNoteInput {
  /** Сколько файлов реально доехало до Storage. */
  manifestCount: number;
  /** Имена, которые агент назвал, но содержимое не приложил. */
  claimed: string[];
  /** Отклонены на валидации (тип, размер, магия байтов). */
  rejected: DeliveryProblem[];
  /** Не доехали: забор по source_path, загрузка в Storage, вставка манифеста. */
  failed: DeliveryProblem[];
}

/** ops_terminal пишет details в комментарий не длиннее этого. */
export const MAX_DETAILS_LENGTH = 2000;

/** Пометка не должна съедать место у самого результата. */
const NOTE_LIMIT = 600;

/**
 * Текст пометки или null, если повода нет: файл доехал, либо агент вообще
 * ничего не присылал (обычная текстовая задача — не шумим).
 */
export function buildDeliveryNote(input: DeliveryNoteInput): string | null {
  if (input.manifestCount > 0) return null;

  const lines: string[] = [];
  for (const name of input.claimed) {
    lines.push(`• ${name} — агент назвал файл, но не приложил содержимое`);
  }
  for (const item of input.rejected) {
    lines.push(`• ${item.filename} — отклонён: ${item.reason}`);
  }
  for (const item of input.failed) {
    lines.push(`• ${item.filename} — не доставлен: ${item.reason}`);
  }
  if (lines.length === 0) return null;

  const note = [
    '⚠️ Файл не доставлен — результат только текстом.',
    ...lines,
    'Файл в этом прогоне не создан, данные — в тексте выше.',
    'Могу отдать результат файлом в текстовом формате: CSV для таблиц, MD или TXT для документов. Напишите об этом при отправлении задачи на доработку.',
  ].join('\n');

  return note.slice(0, NOTE_LIMIT);
}

/**
 * Дописывает пометку к details, не выходя за лимит комментария: при нехватке
 * места урезается результат, а не причина (иначе человек снова не узнает, что
 * файл потерялся).
 */
export function withDeliveryNote(
  details: string | null,
  note: string | null,
): string | null {
  if (!note) return details;
  const base = details ?? '';
  const room = MAX_DETAILS_LENGTH - note.length - 2;
  const head = room > 0 ? base.slice(0, room) : '';
  const joined = head ? `${head}\n\n${note}` : note;
  return joined.slice(0, MAX_DETAILS_LENGTH);
}
