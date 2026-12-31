// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/submitResult.ts
//
// ONIT-61: инструмент submit_result — строгая схема сдачи результата агента.
// Модуль чистый (без Deno/сетевых API): его импортируют и Edge Function, и vitest.
//
// Правила:
//   • additionalProperties: false на корне и на вложениях — лишние ключи
//     отклоняются, чтобы модель не протаскивала старый конверт/мусор;
//   • ошибки возвращаются списком issues (path + message): loop отдаёт их
//     модели как tool-ошибку, и она может исправиться в следующем раунде;
//   • attachments (файлы агента) и attachment_ids (файлы, созданные runtime-
//     инструментами) живут раздельно; суммарно не больше MAX_ATTACHMENTS;
//   • attachment_ids проверяются на UUID здесь, а принадлежность исполнению —
//     в persistAttachments.resolveGeneratedAttachments (нужен Supabase).

import {
  ALLOWED_EXTENSIONS,
  MAX_ATTACHMENTS,
  MAX_FILENAME_LENGTH,
  MAX_SOURCE_PATH_LENGTH,
  TEXT_EXTENSIONS,
  extensionOf,
  sanitizeFilename,
} from './attachments.ts';

export const SUBMIT_RESULT_TOOL_NAME = 'submit_result';

export const SUBMIT_RESULT_DESCRIPTION =
  'Сдать финальный результат задачи. Вызывай один раз, когда работа выполнена; ' +
  'не смешивай с другими инструментами в одном ответе. ' +
  'outcome=review — готово (нужен непустой details); escalate — нужен человек; ' +
  'handoff — передать другому агенту (нужен next_owner). ' +
  'summary — краткий итог 1–3 предложения; details — развёрнутый человеческий текст; ' +
  'metadata — служебные поля; контрольная точка: при outcome=escalate передай metadata {checkpoint:true, remaining_steps:string[], next_action:string}, и человек решит, продолжать ли; ' +
  'если не хватает информации — outcome=escalate, metadata: {escalation_reason:"insufficient_context", suggested_action:"<короткий вопрос человеку>"} — это вопрос агенту, не контрольная точка; ' +
  'attachments — файлы {filename, source_path|content_text|content_base64, caption?}; ' +
  'attachment_ids — id файлов, созданных инструментами; recommendation — необязательная рекомендация.';

const ATTACHMENT_SHAPE = {
  type: 'object',
  additionalProperties: false,
  required: ['filename'],
  properties: {
    filename: { type: 'string', minLength: 1, maxLength: MAX_FILENAME_LENGTH },
    source_path: { type: 'string', maxLength: MAX_SOURCE_PATH_LENGTH },
    content_text: { type: 'string' },
    content_base64: { type: 'string' },
    caption: { type: 'string' },
  },
};

export const SUBMIT_RESULT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'summary'],
  properties: {
    outcome: {
      type: 'string',
      enum: ['review', 'escalate', 'handoff'],
      description: 'review=готово, escalate=нужен человек, handoff=другому агенту',
    },
    summary: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
      description: 'Краткий итог работы, 1–3 предложения, без markdown',
    },
    details: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description:
        'Развёрнутый человеческий текст для комментария задачи (до 2000 символов); для review обязателен',
    },
    metadata: {
      type: 'object',
      description: 'Свободные служебные поля (не более 8 КБ JSON)',
    },
    next_owner: {
      anyOf: [{ type: 'string', maxLength: 60 }, { type: 'null' }],
      description: 'Имя агента при handoff; в остальных случаях null',
    },
    recommendation: {
      anyOf: [{ type: 'string', maxLength: 2000 }, { type: 'null' }],
      description: 'Необязательная рекомендация агенту/человеку',
    },
    attachments: {
      type: 'array',
      maxItems: MAX_ATTACHMENTS,
      items: ATTACHMENT_SHAPE,
      description: 'Файлы-артефакты агента (source_path / content_text / content_base64)',
    },
    attachment_ids: {
      type: 'array',
      maxItems: MAX_ATTACHMENTS,
      items: { type: 'string' },
      description: 'UUID вложений, уже сгенерированных инструментами в этом исполнении',
    },
  },
};

export interface SubmitResultIssue {
  path: string;
  message: string;
}

export interface ValidatedSubmitResult {
  result: import('./provider.ts').AgentRunResult;
  attachmentIds: string[];
}

export type SubmitResultValidation =
  | { ok: true; value: ValidatedSubmitResult }
  | { ok: false; issues: SubmitResultIssue[] };

const ALLOWED_OUTCOMES = new Set(['review', 'escalate', 'handoff']);
const ALLOWED_ROOT_KEYS = new Set([
  'outcome',
  'summary',
  'details',
  'metadata',
  'next_owner',
  'recommendation',
  'attachments',
  'attachment_ids',
]);
const ALLOWED_ATTACHMENT_KEYS = new Set([
  'filename',
  'source_path',
  'content_text',
  'content_base64',
  'caption',
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_METADATA_BYTES = 8 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

function looksLikeJsonText(value: string): boolean {
  const text = value.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function validateSubmitResult(raw: unknown): SubmitResultValidation {
  const issues: SubmitResultIssue[] = [];
  const add = (path: string, message: string) => {
    issues.push({ path, message });
  };

  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент submit_result должен быть объектом.' }] };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      add(`$.${key}`, 'Лишний ключ — схема submit_result его не допускает.');
    }
  }

  // outcome
  const outcomeRaw = asTrimmedString(raw.outcome);
  if (!outcomeRaw || !ALLOWED_OUTCOMES.has(outcomeRaw)) {
    add('$.outcome', 'Укажите outcome: review, escalate или handoff.');
  }
  const outcome = outcomeRaw && ALLOWED_OUTCOMES.has(outcomeRaw) ? outcomeRaw : null;

  // summary
  const summaryRaw = asTrimmedString(raw.summary);
  if (!summaryRaw) {
    add('$.summary', 'summary обязателен и не может быть пустым.');
  } else if (summaryRaw.length > 2000) {
    add('$.summary', 'summary длиннее 2000 символов.');
  }

  // details
  let details: string | null = null;
  if (raw.details !== undefined && raw.details !== null) {
    if (typeof raw.details !== 'string') {
      add('$.details', 'details должен быть строкой или null.');
    } else {
      const trimmed = raw.details.trim();
      if (trimmed.length > 2000) {
        add('$.details', 'details длиннее 2000 символов.');
      } else if (trimmed && looksLikeJsonText(trimmed)) {
        add('$.details', 'details должен быть человеческим текстом, а не JSON.');
      } else {
        details = trimmed || null;
      }
    }
  }
  if (outcome === 'review' && !details) {
    add('$.details', 'Для outcome=review нужен непустой details с развёрнутым результатом.');
  }

  // metadata
  let metadata: Record<string, unknown> = {};
  let checkpointPayload: { remainingSteps: string[]; nextAction: string } | null = null;
  if (raw.metadata !== undefined && raw.metadata !== null) {
    if (!isPlainObject(raw.metadata)) {
      add('$.metadata', 'metadata должен быть объектом.');
    } else {
      if (byteLength(JSON.stringify(raw.metadata)) > MAX_METADATA_BYTES) {
        add('$.metadata', 'metadata больше 8 КБ JSON.');
      } else {
        metadata = raw.metadata;
      }
    }
  }

  // ONIT-71: контрольная точка в metadata (outcome=escalate).
  if (metadata.checkpoint !== undefined) {
    if (typeof metadata.checkpoint !== 'boolean') {
      add('$.metadata.checkpoint', 'checkpoint должен быть boolean.');
    } else if (metadata.checkpoint === true) {
      if (outcome && outcome !== 'escalate') {
        add('$.outcome', 'checkpoint допустим только при outcome=escalate.');
      }
      const nextActionRaw = metadata.next_action;
      let nextAction = '';
      if (typeof nextActionRaw !== 'string' || !nextActionRaw.trim()) {
        add('$.metadata.next_action', 'Для checkpoint нужен непустой next_action.');
      } else {
        nextAction = nextActionRaw.trim();
        if (nextAction.length > 500) {
          add('$.metadata.next_action', 'next_action длиннее 500 символов.');
        }
      }
      const stepsRaw = metadata.remaining_steps;
      const steps: string[] = [];
      let stepsTotal = 0;
      if (!Array.isArray(stepsRaw)) {
        add('$.metadata.remaining_steps', 'remaining_steps должен быть массивом строк.');
      } else {
        if (stepsRaw.length > 20) {
          add('$.metadata.remaining_steps', 'Не больше 20 шагов.');
        }
        stepsRaw.forEach((entry, i) => {
          if (typeof entry !== 'string' || !entry.trim()) {
            add(`$.metadata.remaining_steps[${i}]`, 'Шаг должен быть непустой строкой.');
            return;
          }
          const text = entry.trim();
          if (text.length > 500) {
            add(`$.metadata.remaining_steps[${i}]`, 'Шаг длиннее 500 символов.');
            return;
          }
          steps.push(text);
          stepsTotal += text.length;
        });
        if (stepsTotal > 4000) {
          add('$.metadata.remaining_steps', 'Суммарно шаги длиннее 4000 символов.');
        }
      }
      if (nextAction && Array.isArray(stepsRaw)) {
        checkpointPayload = { remainingSteps: steps, nextAction };
      }
    }
  }

  // next_owner
  let nextOwner: string | null = null;
  if (raw.next_owner !== undefined && raw.next_owner !== null) {
    if (typeof raw.next_owner !== 'string') {
      add('$.next_owner', 'next_owner должен быть строкой или null.');
    } else {
      const owner = raw.next_owner.trim();
      if (owner.length > 60) {
        add('$.next_owner', 'next_owner длиннее 60 символов.');
      } else if (owner) {
        nextOwner = owner;
      }
    }
  }
  if (outcome === 'handoff' && !nextOwner) {
    add('$.next_owner', 'Для outcome=handoff нужен непустой next_owner.');
  }
  if (outcome && outcome !== 'handoff' && nextOwner) {
    add('$.next_owner', 'next_owner допустим только при outcome=handoff.');
  }

  // recommendation (optional, сохраняет поведение карточек)
  let recommendation: string | null = null;
  if (raw.recommendation !== undefined && raw.recommendation !== null) {
    if (typeof raw.recommendation !== 'string') {
      add('$.recommendation', 'recommendation должен быть строкой или null.');
    } else {
      const rec = raw.recommendation.trim();
      if (rec.length > 2000) {
        add('$.recommendation', 'recommendation длиннее 2000 символов.');
      } else {
        recommendation = rec || null;
      }
    }
  }

  // attachments
  const attachments: import('./provider.ts').AgentAttachment[] = [];
  if (raw.attachments !== undefined && raw.attachments !== null) {
    if (!Array.isArray(raw.attachments)) {
      add('$.attachments', 'attachments должен быть массивом.');
    } else {
      if (raw.attachments.length > MAX_ATTACHMENTS) {
        add('$.attachments', `Не больше ${MAX_ATTACHMENTS} файлов.`);
      }
      raw.attachments.forEach((item, index) => {
        const basePath = `$.attachments[${index}]`;
        if (!isPlainObject(item)) {
          add(basePath, 'Элемент attachments должен быть объектом.');
          return;
        }
        for (const key of Object.keys(item)) {
          if (!ALLOWED_ATTACHMENT_KEYS.has(key)) {
            add(`${basePath}.${key}`, 'Лишний ключ вложения.');
          }
        }
        const filenameRaw = asTrimmedString(item.filename);
        let filenameOk = false;
        if (!filenameRaw) {
          add(`${basePath}.filename`, 'filename обязателен.');
        } else if (filenameRaw.length > MAX_FILENAME_LENGTH) {
          add(`${basePath}.filename`, `filename длиннее ${MAX_FILENAME_LENGTH} символов.`);
        } else if (sanitizeFilename(filenameRaw) !== filenameRaw) {
          add(`${basePath}.filename`, 'filename не должен содержать путь.');
        } else {
          const ext = extensionOf(filenameRaw);
          if (!ALLOWED_EXTENSIONS.has(ext)) {
            add(`${basePath}.filename`, `Недопустимое расширение файла: ${ext || '—'}.`);
          } else {
            filenameOk = true;
          }
        }

        const sourcePath = asTrimmedString(item.source_path);
        const contentText = typeof item.content_text === 'string' ? item.content_text : '';
        const contentBase64 = typeof item.content_base64 === 'string' ? item.content_base64 : '';
        const sourceCount = [sourcePath, contentText, contentBase64].filter(Boolean).length;
        if (sourceCount !== 1) {
          add(basePath, 'Укажите ровно один источник файла: source_path, content_text или content_base64.');
        }
        if (sourcePath && sourcePath.length > MAX_SOURCE_PATH_LENGTH) {
          add(`${basePath}.source_path`, `source_path длиннее ${MAX_SOURCE_PATH_LENGTH} символов.`);
        }
        if (contentText && filenameOk && !TEXT_EXTENSIONS.has(extensionOf(filenameRaw!))) {
          add(`${basePath}.content_text`, 'content_text допустим только для csv, txt и md.');
        }
        if (item.caption !== undefined && item.caption !== null && typeof item.caption !== 'string') {
          add(`${basePath}.caption`, 'caption должен быть строкой.');
        }

        if (!filenameOk || sourceCount !== 1) return;
        const attachment: import('./provider.ts').AgentAttachment = { filename: filenameRaw! };
        if (sourcePath) attachment.source_path = sourcePath;
        if (contentText) attachment.content_text = contentText;
        if (contentBase64) attachment.content_base64 = contentBase64;
        if (typeof item.caption === 'string' && item.caption.trim()) {
          attachment.caption = item.caption.trim();
        }
        attachments.push(attachment);
      });
    }
  }

  // attachment_ids
  const attachmentIds: string[] = [];
  if (raw.attachment_ids !== undefined && raw.attachment_ids !== null) {
    if (!Array.isArray(raw.attachment_ids)) {
      add('$.attachment_ids', 'attachment_ids должен быть массивом.');
    } else {
      if (raw.attachment_ids.length > MAX_ATTACHMENTS) {
        add('$.attachment_ids', `Не больше ${MAX_ATTACHMENTS} attachment_id.`);
      }
      raw.attachment_ids.forEach((id, index) => {
        if (typeof id !== 'string' || !UUID_RE.test(id.trim())) {
          add(`$.attachment_ids[${index}]`, 'attachment_id должен быть UUID.');
          return;
        }
        const normalized = id.trim().toLowerCase();
        if (!attachmentIds.includes(normalized)) attachmentIds.push(normalized);
      });
    }
  }

  if (attachments.length + attachmentIds.length > MAX_ATTACHMENTS) {
    add(
      '$.attachments',
      `Суммарно attachments и attachment_ids — не больше ${MAX_ATTACHMENTS} файлов.`,
    );
  }

  if (issues.length > 0) return { ok: false, issues };
  if (!outcome || !summaryRaw) {
    return { ok: false, issues: [{ path: '$', message: 'Не хватает обязательных полей.' }] };
  }

  const { checkpoint_synthesized: _synthesized, ...cleanMetadata } = metadata;
  const resultMetadata = checkpointPayload
    ? {
        ...cleanMetadata,
        checkpoint: true,
        remaining_steps: checkpointPayload.remainingSteps,
        next_action: checkpointPayload.nextAction,
      }
    : cleanMetadata;

  const result: import('./provider.ts').AgentRunResult = {
    outcome,
    summary: summaryRaw,
    details,
    metadata: resultMetadata,
    nextOwner,
    recommendation,
    attachments,
    attachmentIds,
    claimedFiles: [],
    coerced: false,
  };
  return { ok: true, value: { result, attachmentIds } };
}
