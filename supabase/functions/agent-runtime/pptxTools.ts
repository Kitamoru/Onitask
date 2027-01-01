// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/pptxTools.ts
//
// ONIT-67 / PPTX v3: инструмент create_pptx для цикла hosted-агента.
// Чистый модуль без esm.sh: JSON-схема, строгая валидация входа v3, загрузка
// изображений (вложение задачи или https-URL с SSRF-фильтром) и фабрика с
// инъекцией рендерера. Возвращает только attachment_id; байты проходят
// проверку размера/сигнатуры PK и загружаются через uploadGeneratedArtifact.

import { MAX_FILENAME_LENGTH, extensionOf, sanitizeFilename } from './attachments.ts';
import { MAX_ARTIFACT_BYTES, uploadGeneratedArtifact } from './persistAttachments.ts';
import type { ToolDefinition, ToolExecutionResult } from './toolRegistry.ts';
import {
  PPTX_THEME_NAMES,
  normalizeHexColor,
  type PptxBrand,
  type PptxThemeName,
} from './pptxTheme.ts';
import type {
  BuildPptxInput,
  CreatePptxInput,
  CreatePptxSlide,
  PptxBullet,
  PptxChart,
  PptxColumn,
  PptxCover,
  PptxImageRef,
  PptxMetric,
  PptxStep,
  PptxTable,
} from './pptxBuilder.ts';
import {
  PPTX_LAYOUT_NAMES,
  MAX_PPTX_METRICS,
  MAX_PPTX_STEPS,
  MAX_PPTX_METRIC_LABEL,
  MAX_PPTX_METRIC_VALUE,
  MAX_PPTX_METRIC_HINT,
  MAX_PPTX_STEP_TITLE,
  MAX_PPTX_STEP_TEXT,
} from './pptxLayouts.ts';

export {
  MAX_PPTX_METRICS,
  MAX_PPTX_STEPS,
  MAX_PPTX_METRIC_LABEL,
  MAX_PPTX_METRIC_VALUE,
  MAX_PPTX_METRIC_HINT,
  MAX_PPTX_STEP_TITLE,
  MAX_PPTX_STEP_TEXT,
};
import { detectImageMime } from './imageGeneration.ts';
import { PPTX_ICON_NAMES } from './pptxIcons.ts';
import { defaultResolveHosts, isBlockedHostname, resolveValidatedHost } from './webTools.ts';
import type { PinnedFetchImpl } from './webTools.ts';

export const CREATE_PPTX_TOOL_NAME = 'create_pptx';
export const MAX_PPTX_SLIDES = 30;
export const MAX_PPTX_TITLE_LENGTH = 200;
export const MAX_PPTX_SUBTITLE_LENGTH = 300;
export const MAX_PPTX_SLIDE_HEADING = 200;
export const MAX_PPTX_SUBHEADING_LENGTH = 300;
export const MAX_PPTX_BULLETS_PER_SLIDE = 20;
export const MAX_PPTX_BULLET_LENGTH = 500;
export const MAX_PPTX_TOTAL_TEXT = 30_000;
export const MAX_PPTX_COLUMNS = 2;
export const MAX_PPTX_TABLE_COLUMNS = 8;
export const MAX_PPTX_TABLE_ROWS = 15;
export const MAX_PPTX_TABLE_CELL_LENGTH = 500;
export const MAX_PPTX_CHART_SERIES = 4;
export const MAX_PPTX_CHART_POINTS = 12;
export const MAX_PPTX_NOTES_LENGTH = 1000;
export const MAX_PPTX_IMAGES = 6;
export const MAX_PPTX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_PPTX_TOTAL_IMAGES_BYTES = 6 * 1024 * 1024;
export const MAX_PPTX_IMAGE_FETCH_MS = 8000;
export const MAX_PPTX_URL_LENGTH = 2000;
export const MAX_PPTX_REDIRECTS = 2;
export const MIN_TOOL_BUDGET_MS = 2000;

const SLIDE_LAYOUTS = PPTX_LAYOUT_NAMES;
type PptxLayoutName = (typeof SLIDE_LAYOUTS)[number];

const CHART_TYPES = ['bar', 'line', 'pie', 'doughnut'] as const;
const IMAGE_FITS = ['cover', 'contain'] as const;

const METRIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['label', 'value'],
  properties: {
    label: { type: 'string', minLength: 1, maxLength: MAX_PPTX_METRIC_LABEL },
    value: {
      anyOf: [
        { type: 'string', minLength: 1, maxLength: MAX_PPTX_METRIC_VALUE },
        { type: 'number' },
      ],
    },
    hint: { type: 'string', maxLength: MAX_PPTX_METRIC_HINT },
    icon: { type: 'string', enum: [...PPTX_ICON_NAMES] },
  },
};

const STEP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: MAX_PPTX_STEP_TITLE },
    text: { type: 'string', maxLength: MAX_PPTX_STEP_TEXT },
  },
};

const IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachment_id: { type: 'string', minLength: 1, maxLength: 100 },
    url: { type: 'string', minLength: 1, maxLength: MAX_PPTX_URL_LENGTH },
    alt: { type: 'string', maxLength: 200 },
    caption: { type: 'string', maxLength: 200 },
    fit: { type: 'string', enum: [...IMAGE_FITS] },
  },
};

const COVER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    image: IMAGE_SCHEMA,
  },
  description: 'Оформление автообложки: image из вложения или https-URL',
};

const SLIDE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    layout: { type: 'string', enum: [...SLIDE_LAYOUTS] },
    heading: { type: 'string', minLength: 1, maxLength: MAX_PPTX_SLIDE_HEADING },
    subheading: { type: 'string', minLength: 1, maxLength: MAX_PPTX_SUBHEADING_LENGTH },
    bullets: {
      type: 'array',
      maxItems: MAX_PPTX_BULLETS_PER_SLIDE,
      items: {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: MAX_PPTX_BULLET_LENGTH },
          {
            type: 'object',
            additionalProperties: false,
            required: ['text'],
            properties: {
              text: { type: 'string', minLength: 1, maxLength: MAX_PPTX_BULLET_LENGTH },
              level: { type: 'integer', minimum: 0, maximum: 2 },
            },
          },
        ],
      },
    },
    columns: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PPTX_COLUMNS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['heading'],
        properties: {
          heading: { type: 'string', minLength: 1, maxLength: MAX_PPTX_SLIDE_HEADING },
          bullets: {
            type: 'array',
            maxItems: MAX_PPTX_BULLETS_PER_SLIDE,
            items: { type: 'string', minLength: 1, maxLength: MAX_PPTX_BULLET_LENGTH },
          },
          icon: { type: 'string', enum: [...PPTX_ICON_NAMES] },
        },
      },
    },
    metrics: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PPTX_METRICS,
      items: METRIC_SCHEMA,
    },
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PPTX_STEPS,
      items: STEP_SCHEMA,
    },
    image: IMAGE_SCHEMA,
    table: {
      type: 'object',
      additionalProperties: false,
      required: ['headers', 'rows'],
      properties: {
        headers: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PPTX_TABLE_COLUMNS,
          items: { type: 'string', minLength: 1, maxLength: MAX_PPTX_TABLE_CELL_LENGTH },
        },
        rows: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PPTX_TABLE_ROWS,
          items: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_PPTX_TABLE_COLUMNS,
            items: {
              anyOf: [
                { type: 'string', maxLength: MAX_PPTX_TABLE_CELL_LENGTH },
                { type: 'number' },
              ],
            },
          },
        },
        caption: { type: 'string', maxLength: 200 },
      },
    },
    chart: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'labels', 'series'],
      properties: {
        type: { type: 'string', enum: [...CHART_TYPES] },
        title: { type: 'string', maxLength: 200 },
        labels: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PPTX_CHART_POINTS,
          items: { type: 'string', minLength: 1, maxLength: 100 },
        },
        series: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PPTX_CHART_SERIES,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'values'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 100 },
              values: {
                type: 'array',
                minItems: 1,
                maxItems: MAX_PPTX_CHART_POINTS,
                items: { type: 'number' },
              },
            },
          },
        },
      },
    },
    notes: { type: 'string', maxLength: MAX_PPTX_NOTES_LENGTH },
  },
};

export const CREATE_PPTX_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'filename', 'slides'],
  properties: {
    title: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PPTX_TITLE_LENGTH,
      description: 'Заголовок презентации (титульный слайд)',
    },
    subtitle: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PPTX_SUBTITLE_LENGTH,
      description: 'Подзаголовок на титульном слайде',
    },
    filename: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_FILENAME_LENGTH,
      description: 'Имя файла с расширением .pptx (без пути)',
    },
    theme: {
      type: 'string',
      enum: [...PPTX_THEME_NAMES],
      description: 'Тема оформления: light-corporate (по умолчанию), dark-tech, warm-minimal, accent-vivid',
    },
    brand: {
      type: 'object',
      additionalProperties: false,
      properties: {
        primary_color: { type: 'string', pattern: '^[0-9a-fA-F]{6}$' },
        accent_color: { type: 'string', pattern: '^[0-9a-fA-F]{6}$' },
        logo_attachment_id: { type: 'string', minLength: 1, maxLength: 100 },
        subtitle: { type: 'string', minLength: 1, maxLength: MAX_PPTX_SUBTITLE_LENGTH },
      },
      description: 'Фирменные цвета (hex без #), логотип из вложений и подзаголовок',
    },
    cover: COVER_SCHEMA,
    slides: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_PPTX_SLIDES,
      items: SLIDE_SCHEMA,
      description:
        'Слайды после автообложки: layout (title-content|section|two-column|comparison|kpi|process|table|chart|quote|image-left|image-right|image-full|closing), heading, subheading, bullets, columns, metrics, steps, image, table, chart, notes',
    },
  },
};

export const CREATE_PPTX_DESCRIPTION =
  'Создать оформленную презентацию .pptx на сервере (slide masters + дизайн-токены + автоподбор кегля) и вернуть attachment_id. ' +
  'Вход: title, subtitle?, filename (.pptx), theme? (light-corporate|dark-tech|warm-minimal|accent-vivid), brand? ({primary_color, accent_color, logo_attachment_id, subtitle}), cover? ({image?}), slides[]. ' +
  'title/subtitle создают обложку автоматически; slides[] — только слайды после обложки (всего слайдов = 1 + slides.length). Картинка на обложке — cover.image, не отдельный титульный слайд. ' +
  'Пресеты слайда: title-content (bullets), section, two-column/comparison (columns), kpi (metrics[{label,value,hint?}]), process (steps[{title,text?}]), table, chart, quote, image-left/image-right/image-full, closing. ' +
  'heading?, subheading?, bullets? (строки или {text, level}), columns? ({heading, bullets?, icon?}), metrics? ({label, value, hint?, icon?}), steps? ({title, text?}), image? ({attachment_id} или {url}, fit?: cover|contain), table? ({headers, rows}), chart? ({type, labels, series}), notes?. ' +
  'closing без bullets — финальная плашка «Спасибо», closing с bullets — выводы списком. ' +
  'Для table/chart/two-column/comparison/kpi/process/image-* обязательны соответствующие поля. Изображения — attachment_id из вложений задачи или https-URL (PNG/JPEG/GIF, до 2 МБ, до 6 штук). ' +
  'После успеха передай attachment_id в submit_result.attachment_ids. Лимиты: до 30 слайдов, 20 буллитов на слайд, 4 метрики KPI, 5 шагов process, 30 000 символов суммарно, файл до 10 МБ.';

export interface CreatePptxIssue {
  path: string;
  message: string;
}

export type CreatePptxValidation =
  | { ok: true; value: CreatePptxInput }
  | { ok: false; issues: CreatePptxIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

interface TextCounter {
  total: number;
}

function parseImage(
  raw: unknown,
  base: string,
  add: (path: string, message: string) => void,
): PptxImageRef | undefined {
  if (!isPlainObject(raw)) {
    add(base, 'image должен быть объектом.');
    return undefined;
  }
  const allowed = new Set(['attachment_id', 'url', 'alt', 'caption', 'fit']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) add(base + '.' + key, 'Лишний ключ image.');
  }
  const hasAttachment = raw.attachment_id !== undefined;
  const hasUrl = raw.url !== undefined;
  if (hasAttachment === hasUrl) {
    add(base, 'Нужно указать ровно одно из полей: attachment_id или url.');
  }
  const out: PptxImageRef = {};
  if (hasAttachment) {
    const value = asTrimmed(raw.attachment_id);
    if (!value) add(base + '.attachment_id', 'attachment_id не может быть пустым.');
    else if (value.length > 100) add(base + '.attachment_id', 'attachment_id длиннее 100 символов.');
    else out.attachment_id = value;
  }
  if (hasUrl) {
    const value = asTrimmed(raw.url);
    if (!value) {
      add(base + '.url', 'url не может быть пустым.');
    } else if (value.length > MAX_PPTX_URL_LENGTH) {
      add(base + '.url', 'url длиннее ' + MAX_PPTX_URL_LENGTH + ' символов.');
    } else {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'https:') add(base + '.url', 'Разрешены только https-адреса.');
        else if (parsed.username || parsed.password) add(base + '.url', 'URL с логином/паролем не допускается.');
        else out.url = value;
      } catch {
        add(base + '.url', 'url должен быть корректным адресом.');
      }
    }
  }
  if (raw.alt !== undefined) {
    const alt = asTrimmed(raw.alt);
    if (alt === null) add(base + '.alt', 'alt должен быть строкой.');
    else if (alt.length > 200) add(base + '.alt', 'alt длиннее 200 символов.');
    else if (alt) out.alt = alt;
  }
  if (raw.caption !== undefined) {
    const caption = asTrimmed(raw.caption);
    if (caption === null) add(base + '.caption', 'caption должен быть строкой.');
    else if (caption.length > 200) add(base + '.caption', 'caption длиннее 200 символов.');
    else if (caption) out.caption = caption;
  }
  if (raw.fit !== undefined) {
    if (typeof raw.fit !== 'string' || !(IMAGE_FITS as readonly string[]).includes(raw.fit)) {
      add(base + '.fit', 'fit должен быть cover или contain.');
    } else {
      out.fit = raw.fit as 'cover' | 'contain';
    }
  }
  return out;
}

function parseBullets(
  raw: unknown,
  base: string,
  add: (path: string, message: string) => void,
  counter: TextCounter,
): Array<string | PptxBullet> | undefined {
  if (!Array.isArray(raw)) {
    add(base, 'bullets должен быть массивом строк или объектов {text, level}.');
    return undefined;
  }
  if (raw.length > MAX_PPTX_BULLETS_PER_SLIDE) {
    add(base, 'Не больше ' + MAX_PPTX_BULLETS_PER_SLIDE + ' буллитов на слайд.');
  }
  const out: Array<string | PptxBullet> = [];
  raw.forEach((entry, index) => {
    const at = base + '[' + index + ']';
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (!text) add(at, 'Буллит не может быть пустым.');
      else if (text.length > MAX_PPTX_BULLET_LENGTH) {
        add(at, 'Буллит длиннее ' + MAX_PPTX_BULLET_LENGTH + ' символов.');
      } else {
        out.push(text);
        counter.total += text.length;
      }
      return;
    }
    if (!isPlainObject(entry)) {
      add(at, 'Буллит должен быть строкой или объектом {text, level}.');
      return;
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'text' && key !== 'level') add(at + '.' + key, 'Лишний ключ буллита.');
    }
    const text = asTrimmed(entry.text);
    if (!text) {
      add(at + '.text', 'text буллита обязателен.');
      return;
    }
    if (text.length > MAX_PPTX_BULLET_LENGTH) {
      add(at + '.text', 'Буллит длиннее ' + MAX_PPTX_BULLET_LENGTH + ' символов.');
      return;
    }
    const bullet: PptxBullet = { text };
    if (entry.level !== undefined) {
      if (
        typeof entry.level !== 'number' ||
        !Number.isInteger(entry.level) ||
        entry.level < 0 ||
        entry.level > 2
      ) {
        add(at + '.level', 'level должен быть целым от 0 до 2.');
      } else {
        bullet.level = entry.level;
      }
    }
    out.push(bullet);
    counter.total += text.length;
  });
  return out;
}

function parseColumns(
  raw: unknown,
  base: string,
  add: (path: string, message: string) => void,
  counter: TextCounter,
): PptxColumn[] | undefined {
  if (!Array.isArray(raw)) {
    add(base, 'columns должен быть массивом из 1–2 колонок.');
    return undefined;
  }
  if (raw.length === 0 || raw.length > MAX_PPTX_COLUMNS) {
    add(base, 'columns должен содержать от 1 до ' + MAX_PPTX_COLUMNS + ' колонок.');
  }
  const out: PptxColumn[] = [];
  raw.slice(0, MAX_PPTX_COLUMNS).forEach((entry, index) => {
    const at = base + '[' + index + ']';
    if (!isPlainObject(entry)) {
      add(at, 'Колонка должна быть объектом.');
      return;
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'heading' && key !== 'bullets' && key !== 'icon') {
        add(at + '.' + key, 'Лишний ключ колонки.');
      }
    }
    let columnIcon: unknown;
    if (entry.icon !== undefined) {
      if (typeof entry.icon !== 'string' || !(PPTX_ICON_NAMES as readonly string[]).includes(entry.icon)) {
        add(at + '.icon', 'icon должен быть одним из: ' + PPTX_ICON_NAMES.join(', ') + '.');
      } else {
        columnIcon = entry.icon;
      }
    }
    const heading = asTrimmed(entry.heading);
    if (!heading) add(at + '.heading', 'heading колонки обязателен.');
    else if (heading.length > MAX_PPTX_SLIDE_HEADING) {
      add(at + '.heading', 'heading колонки длиннее ' + MAX_PPTX_SLIDE_HEADING + ' символов.');
    } else {
      counter.total += heading.length;
    }
    const column: PptxColumn = { heading: heading ?? '', ...(columnIcon ? { icon: columnIcon } : {}) };
    if (entry.bullets !== undefined) {
      if (!Array.isArray(entry.bullets)) {
        add(at + '.bullets', 'bullets колонки должен быть массивом строк.');
      } else {
        if (entry.bullets.length > MAX_PPTX_BULLETS_PER_SLIDE) {
          add(at + '.bullets', 'Не больше ' + MAX_PPTX_BULLETS_PER_SLIDE + ' буллитов в колонке.');
        }
        const bullets: string[] = [];
        entry.bullets.forEach((value, bulletIndex) => {
          const bulletAt = at + '.bullets[' + bulletIndex + ']';
          const text = asTrimmed(value);
          if (!text) add(bulletAt, 'Буллит колонки не может быть пустым.');
          else if (text.length > MAX_PPTX_BULLET_LENGTH) {
            add(bulletAt, 'Буллит колонки длиннее ' + MAX_PPTX_BULLET_LENGTH + ' символов.');
          } else {
            bullets.push(text);
            counter.total += text.length;
          }
        });
        if (bullets.length > 0) column.bullets = bullets;
      }
    }
    out.push(column);
  });
  return out;
}

function parseMetrics(
  raw: unknown,
  base: string,
  add: (path: string, message: string) => void,
  counter: TextCounter,
): PptxMetric[] | undefined {
  if (!Array.isArray(raw)) {
    add(base, 'metrics должен быть массивом объектов {label, value}.');
    return undefined;
  }
  if (raw.length === 0 || raw.length > MAX_PPTX_METRICS) {
    add(base, 'metrics должен содержать от 1 до ' + MAX_PPTX_METRICS + ' метрик.');
  }
  const out: PptxMetric[] = [];
  raw.slice(0, MAX_PPTX_METRICS).forEach((entry, index) => {
    const at = base + '[' + index + ']';
    if (!isPlainObject(entry)) {
      add(at, 'Метрика должна быть объектом {label, value, hint?}.');
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!['label', 'value', 'hint', 'icon'].includes(key)) add(at + '.' + key, 'Лишний ключ метрики.');
    }
    let metricIcon: unknown;
    if (entry.icon !== undefined) {
      if (typeof entry.icon !== 'string' || !(PPTX_ICON_NAMES as readonly string[]).includes(entry.icon)) {
        add(at + '.icon', 'icon должен быть одним из: ' + PPTX_ICON_NAMES.join(', ') + '.');
      } else {
        metricIcon = entry.icon;
      }
    }
    const label = asTrimmed(entry.label);
    if (!label) add(at + '.label', 'label метрики обязателен.');
    else if (label.length > MAX_PPTX_METRIC_LABEL) {
      add(at + '.label', 'label длиннее ' + MAX_PPTX_METRIC_LABEL + ' символов.');
    } else counter.total += label.length;

    let value: string | null = null;
    if (typeof entry.value === 'number') {
      if (!Number.isFinite(entry.value)) add(at + '.value', 'value должен быть конечным числом.');
      else value = String(entry.value);
    } else {
      value = asTrimmed(entry.value);
    }
    if (!value) add(at + '.value', 'value метрики обязателен.');
    else if (value.length > MAX_PPTX_METRIC_VALUE) {
      add(at + '.value', 'value длиннее ' + MAX_PPTX_METRIC_VALUE + ' символов.');
    } else counter.total += value.length;

    let hint: string | undefined;
    if (entry.hint !== undefined) {
      const parsedHint = asTrimmed(entry.hint);
      if (parsedHint === null) add(at + '.hint', 'hint должен быть строкой.');
      else if (parsedHint.length > MAX_PPTX_METRIC_HINT) {
        add(at + '.hint', 'hint длиннее ' + MAX_PPTX_METRIC_HINT + ' символов.');
      } else if (parsedHint) {
        hint = parsedHint;
        counter.total += parsedHint.length;
      }
    }
    out.push({
      label: label ?? '',
      value: value ?? '',
      ...(hint ? { hint } : {}),
      ...(metricIcon ? { icon: metricIcon } : {}),
    });
  });
  return out;
}

function parseSteps(
  raw: unknown,
  base: string,
  add: (path: string, message: string) => void,
  counter: TextCounter,
): PptxStep[] | undefined {
  if (!Array.isArray(raw)) {
    add(base, 'steps должен быть массивом объектов {title, text?}.');
    return undefined;
  }
  if (raw.length === 0 || raw.length > MAX_PPTX_STEPS) {
    add(base, 'steps должен содержать от 1 до ' + MAX_PPTX_STEPS + ' шагов.');
  }
  const out: PptxStep[] = [];
  raw.slice(0, MAX_PPTX_STEPS).forEach((entry, index) => {
    const at = base + '[' + index + ']';
    if (!isPlainObject(entry)) {
      add(at, 'Шаг должен быть объектом {title, text?}.');
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!['title', 'text'].includes(key)) add(at + '.' + key, 'Лишний ключ шага.');
    }
    const title = asTrimmed(entry.title);
    if (!title) add(at + '.title', 'title шага обязателен.');
    else if (title.length > MAX_PPTX_STEP_TITLE) {
      add(at + '.title', 'title шага длиннее ' + MAX_PPTX_STEP_TITLE + ' символов.');
    } else counter.total += title.length;
    let text: string | undefined;
    if (entry.text !== undefined) {
      const parsed = asTrimmed(entry.text);
      if (parsed === null) add(at + '.text', 'text должен быть строкой.');
      else if (parsed.length > MAX_PPTX_STEP_TEXT) {
        add(at + '.text', 'text шага длиннее ' + MAX_PPTX_STEP_TEXT + ' символов.');
      } else if (parsed) {
        text = parsed;
        counter.total += parsed.length;
      }
    }
    out.push({ title: title ?? '', ...(text ? { text } : {}) });
  });
  return out;
}

function parseTable(
  raw: unknown,
  base: string,
  add: (path: string, message: string) => void,
  counter: TextCounter,
): PptxTable | undefined {
  if (!isPlainObject(raw)) {
    add(base, 'table должен быть объектом.');
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!['headers', 'rows', 'caption'].includes(key)) add(base + '.' + key, 'Лишний ключ table.');
  }
  let headers: string[] = [];
  if (!Array.isArray(raw.headers)) {
    add(base + '.headers', 'headers обязателен и должен быть массивом строк.');
  } else {
    if (raw.headers.length === 0 || raw.headers.length > MAX_PPTX_TABLE_COLUMNS) {
      add(base + '.headers', 'headers должен содержать от 1 до ' + MAX_PPTX_TABLE_COLUMNS + ' колонок.');
    }
    raw.headers.slice(0, MAX_PPTX_TABLE_COLUMNS).forEach((value, index) => {
      const at = base + '.headers[' + index + ']';
      const text = asTrimmed(value);
      if (!text) add(at, 'Заголовок колонки не может быть пустым.');
      else if (text.length > MAX_PPTX_TABLE_CELL_LENGTH) {
        add(at, 'Заголовок колонки длиннее ' + MAX_PPTX_TABLE_CELL_LENGTH + ' символов.');
      } else {
        headers.push(text);
        counter.total += text.length;
      }
    });
  }
  let rows: Array<Array<string | number>> = [];
  if (!Array.isArray(raw.rows)) {
    add(base + '.rows', 'rows обязателен и должен быть массивом строк.');
  } else {
    if (raw.rows.length === 0 || raw.rows.length > MAX_PPTX_TABLE_ROWS) {
      add(base + '.rows', 'rows должен содержать от 1 до ' + MAX_PPTX_TABLE_ROWS + ' строк.');
    }
    raw.rows.slice(0, MAX_PPTX_TABLE_ROWS).forEach((row, rowIndex) => {
      const rowAt = base + '.rows[' + rowIndex + ']';
      if (!Array.isArray(row)) {
        add(rowAt, 'Строка таблицы должна быть массивом.');
        return;
      }
      if (raw.headers !== undefined && Array.isArray(raw.headers) && row.length !== raw.headers.length) {
        add(rowAt, 'Число ячеек в строке должно совпадать с числом headers.');
      }
      if (row.length === 0 || row.length > MAX_PPTX_TABLE_COLUMNS) {
        add(rowAt, 'В строке должно быть от 1 до ' + MAX_PPTX_TABLE_COLUMNS + ' ячеек.');
      }
      const parsedRow: Array<string | number> = [];
      row.slice(0, MAX_PPTX_TABLE_COLUMNS).forEach((cell, cellIndex) => {
        const at = rowAt + '[' + cellIndex + ']';
        if (typeof cell === 'number') {
          if (!Number.isFinite(cell)) add(at, 'Число в таблице должно быть конечным.');
          else parsedRow.push(cell);
        } else if (typeof cell === 'string') {
          const text = cell.trim();
          if (text.length > MAX_PPTX_TABLE_CELL_LENGTH) {
            add(at, 'Ячейка таблицы длиннее ' + MAX_PPTX_TABLE_CELL_LENGTH + ' символов.');
          } else {
            parsedRow.push(text);
            counter.total += text.length;
          }
        } else {
          add(at, 'Ячейка таблицы должна быть строкой или числом.');
        }
      });
      if (parsedRow.length > 0) rows.push(parsedRow);
    });
  }
  const table: PptxTable = { headers, rows };
  if (raw.caption !== undefined) {
    const caption = asTrimmed(raw.caption);
    if (caption === null) add(base + '.caption', 'caption должен быть строкой.');
    else if (caption.length > 200) add(base + '.caption', 'caption длиннее 200 символов.');
    else if (caption) {
      table.caption = caption;
      counter.total += caption.length;
    }
  }
  return table;
}

function parseChart(
  raw: unknown,
  base: string,
  add: (path: string, message: string) => void,
  counter: TextCounter,
): PptxChart | undefined {
  if (!isPlainObject(raw)) {
    add(base, 'chart должен быть объектом.');
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!['type', 'title', 'labels', 'series'].includes(key)) add(base + '.' + key, 'Лишний ключ chart.');
  }
  let type: PptxChart['type'] = 'bar';
  if (typeof raw.type !== 'string' || !(CHART_TYPES as readonly string[]).includes(raw.type)) {
    add(base + '.type', 'type графика должен быть одним из: ' + CHART_TYPES.join(', ') + '.');
  } else {
    type = raw.type as PptxChart['type'];
  }
  let title: string | undefined;
  if (raw.title !== undefined) {
    const value = asTrimmed(raw.title);
    if (value === null) add(base + '.title', 'title должен быть строкой.');
    else if (value.length > 200) add(base + '.title', 'title графика длиннее 200 символов.');
    else if (value) {
      title = value;
      counter.total += value.length;
    }
  }
  let labels: string[] = [];
  if (!Array.isArray(raw.labels)) {
    add(base + '.labels', 'labels обязателен и должен быть массивом строк.');
  } else {
    if (raw.labels.length === 0 || raw.labels.length > MAX_PPTX_CHART_POINTS) {
      add(base + '.labels', 'labels должен содержать от 1 до ' + MAX_PPTX_CHART_POINTS + ' точек.');
    }
    raw.labels.slice(0, MAX_PPTX_CHART_POINTS).forEach((value, index) => {
      const at = base + '.labels[' + index + ']';
      const text = asTrimmed(value);
      if (!text) add(at, 'Метка должна быть непустой строкой.');
      else if (text.length > 100) add(at, 'Метка длиннее 100 символов.');
      else {
        labels.push(text);
        counter.total += text.length;
      }
    });
  }
  const series: PptxChart['series'] = [];
  if (!Array.isArray(raw.series)) {
    add(base + '.series', 'series обязателен и должен быть массивом.');
  } else {
    if (raw.series.length === 0 || raw.series.length > MAX_PPTX_CHART_SERIES) {
      add(base + '.series', 'series должен содержать от 1 до ' + MAX_PPTX_CHART_SERIES + ' серий.');
    }
    raw.series.slice(0, MAX_PPTX_CHART_SERIES).forEach((entry, index) => {
      const at = base + '.series[' + index + ']';
      if (!isPlainObject(entry)) {
        add(at, 'Серия должна быть объектом {name, values}.');
        return;
      }
      for (const key of Object.keys(entry)) {
        if (key !== 'name' && key !== 'values') add(at + '.' + key, 'Лишний ключ серии.');
      }
      const name = asTrimmed(entry.name);
      if (!name) add(at + '.name', 'name серии обязателен.');
      else if (name.length > 100) add(at + '.name', 'name серии длиннее 100 символов.');
      else counter.total += name.length;
      const values: number[] = [];
      if (!Array.isArray(entry.values)) {
        add(at + '.values', 'values должен быть массивом чисел.');
      } else {
        if (entry.values.length === 0 || entry.values.length > MAX_PPTX_CHART_POINTS) {
          add(at + '.values', 'values должен содержать от 1 до ' + MAX_PPTX_CHART_POINTS + ' чисел.');
        }
        if (Array.isArray(raw.labels) && entry.values.length !== raw.labels.length) {
          add(at + '.values', 'Число значений должно совпадать с числом labels.');
        }
        entry.values.slice(0, MAX_PPTX_CHART_POINTS).forEach((value, valueIndex) => {
          if (typeof value !== 'number' || !Number.isFinite(value)) {
            add(at + '.values[' + valueIndex + ']', 'Значение графика должно быть конечным числом.');
          } else {
            values.push(value);
          }
        });
      }
      series.push({ name: name ?? '', values });
    });
  }
  return { type, ...(title ? { title } : {}), labels, series };
}

export function validateCreatePptxArgs(raw: unknown): CreatePptxValidation {
  const issues: CreatePptxIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const counter: TextCounter = { total: 0 };

  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Аргумент create_pptx должен быть объектом.' }] };
  }
  const allowedRoot = new Set(['title', 'subtitle', 'filename', 'theme', 'brand', 'cover', 'slides']);
  for (const key of Object.keys(raw)) {
    if (!allowedRoot.has(key)) add('$.' + key, 'Лишний ключ — схема create_pptx его не допускает.');
  }

  const titleRaw = asTrimmed(raw.title);
  if (!titleRaw) add('$.title', 'title обязателен.');
  else if (titleRaw.length > MAX_PPTX_TITLE_LENGTH) {
    add('$.title', 'title длиннее ' + MAX_PPTX_TITLE_LENGTH + ' символов.');
  } else {
    counter.total += titleRaw.length;
  }

  let rootSubtitle: string | null = null;
  if (raw.subtitle !== undefined) {
    rootSubtitle = asTrimmed(raw.subtitle);
    if (!rootSubtitle) add('$.subtitle', 'subtitle не может быть пустым.');
    else if (rootSubtitle.length > MAX_PPTX_SUBTITLE_LENGTH) {
      add('$.subtitle', 'subtitle длиннее ' + MAX_PPTX_SUBTITLE_LENGTH + ' символов.');
    }
  }

  const filenameRaw = asTrimmed(raw.filename);
  let filenameOk = false;
  if (!filenameRaw) {
    add('$.filename', 'filename обязателен.');
  } else if (filenameRaw.length > MAX_FILENAME_LENGTH) {
    add('$.filename', 'filename длиннее ' + MAX_FILENAME_LENGTH + ' символов.');
  } else if (sanitizeFilename(filenameRaw) !== filenameRaw) {
    add('$.filename', 'filename не должен содержать путь.');
  } else if (extensionOf(filenameRaw) !== 'pptx') {
    add('$.filename', 'filename должен оканчиваться на .pptx.');
  } else {
    filenameOk = true;
  }

  let theme: PptxThemeName | undefined;
  if (raw.theme !== undefined) {
    if (typeof raw.theme !== 'string' || !(PPTX_THEME_NAMES as readonly string[]).includes(raw.theme)) {
      add('$.theme', 'theme должен быть одним из: ' + PPTX_THEME_NAMES.join(', ') + '.');
    } else {
      theme = raw.theme as PptxThemeName;
    }
  }

  let brand: PptxBrand | undefined;
  let brandSubtitle: string | null = null;
  if (raw.brand !== undefined) {
    if (!isPlainObject(raw.brand)) {
      add('$.brand', 'brand должен быть объектом.');
    } else {
      const allowedBrand = new Set(['primary_color', 'accent_color', 'logo_attachment_id', 'subtitle']);
      for (const key of Object.keys(raw.brand)) {
        if (!allowedBrand.has(key)) add('$.brand.' + key, 'Лишний ключ brand.');
      }
      const parsedBrand: PptxBrand = {};
      if (raw.brand.primary_color !== undefined) {
        const color = normalizeHexColor(raw.brand.primary_color);
        if (!color) add('$.brand.primary_color', 'primary_color должен быть hex из 6 символов без #.');
        else parsedBrand.primary_color = color;
      }
      if (raw.brand.accent_color !== undefined) {
        const color = normalizeHexColor(raw.brand.accent_color);
        if (!color) add('$.brand.accent_color', 'accent_color должен быть hex из 6 символов без #.');
        else parsedBrand.accent_color = color;
      }
      if (raw.brand.logo_attachment_id !== undefined) {
        const value = asTrimmed(raw.brand.logo_attachment_id);
        if (!value) add('$.brand.logo_attachment_id', 'logo_attachment_id не может быть пустым.');
        else if (value.length > 100) {
          add('$.brand.logo_attachment_id', 'logo_attachment_id длиннее 100 символов.');
        } else parsedBrand.logo_attachment_id = value;
      }
      if (raw.brand.subtitle !== undefined) {
        const value = asTrimmed(raw.brand.subtitle);
        if (!value) add('$.brand.subtitle', 'subtitle не может быть пустым.');
        else if (value.length > MAX_PPTX_SUBTITLE_LENGTH) {
          add('$.brand.subtitle', 'subtitle длиннее ' + MAX_PPTX_SUBTITLE_LENGTH + ' символов.');
        } else {
          parsedBrand.subtitle = value;
          brandSubtitle = value;
        }
      }
      brand = parsedBrand;
    }
  }
  const subtitle = rootSubtitle ?? brandSubtitle ?? undefined;
  if (subtitle) counter.total += subtitle.length;

  const slides: CreatePptxSlide[] = [];
  let imageCount = 0;
  let cover: PptxCover | undefined;
  if (raw.cover !== undefined) {
    if (!isPlainObject(raw.cover)) {
      add('$.cover', 'cover должен быть объектом.');
    } else {
      for (const key of Object.keys(raw.cover)) {
        if (key !== 'image') add('$.cover.' + key, 'Лишний ключ cover.');
      }
      if (raw.cover.image === undefined) {
        add('$.cover.image', 'cover.image обязателен, если указан cover.');
      } else {
        const coverImage = parseImage(raw.cover.image, '$.cover.image', add);
        if (coverImage) {
          cover = { image: coverImage };
          imageCount += 1;
        }
      }
    }
  }
  if (!Array.isArray(raw.slides)) {
    add('$.slides', 'slides должен быть массивом.');
  } else {
    if (raw.slides.length === 0) add('$.slides', 'Нужен хотя бы один слайд.');
    if (raw.slides.length > MAX_PPTX_SLIDES) {
      add('$.slides', 'Не больше ' + MAX_PPTX_SLIDES + ' слайдов.');
    }
    raw.slides.forEach((item, index) => {
      const base = '$.slides[' + index + ']';
      if (!isPlainObject(item)) {
        add(base, 'Слайд должен быть объектом.');
        return;
      }
      const allowedSlide = new Set([
        'layout',
        'heading',
        'subheading',
        'bullets',
        'columns',
        'metrics',
        'steps',
        'image',
        'table',
        'chart',
        'notes',
      ]);
      for (const key of Object.keys(item)) {
        if (!allowedSlide.has(key)) add(base + '.' + key, 'Лишний ключ слайда.');
      }

      const special: Array<[string, PptxLayoutName]> = [
        ['table', 'table'],
        ['chart', 'chart'],
        ['columns', 'two-column'],
        ['metrics', 'kpi'],
        ['steps', 'process'],
        ['image', 'image-right'],
      ];
      const presentSpecial = special.filter(([field]) => item[field] !== undefined);
      let layout: PptxLayoutName = 'title-content';
      if (item.layout !== undefined) {
        if (
          typeof item.layout !== 'string' ||
          !(SLIDE_LAYOUTS as readonly string[]).includes(item.layout)
        ) {
          add(base + '.layout', 'layout должен быть одним из: ' + SLIDE_LAYOUTS.join(', ') + '.');
        } else {
          layout = item.layout as PptxLayoutName;
        }
      } else if (presentSpecial.length > 1) {
        add(
          base + '.layout',
          'layout не указан, но найдено несколько структур (' +
            presentSpecial.map((entry) => entry[0]).join(', ') +
            '); укажи layout явно.',
        );
      } else if (presentSpecial.length === 1) {
        layout = presentSpecial[0][1];
      }

      const allowedByLayout: Record<PptxLayoutName, string[]> = {
        'title-content': ['bullets'],
        section: [],
        closing: ['bullets'],
        quote: [],
        'two-column': ['columns'],
        comparison: ['columns'],
        kpi: ['metrics'],
        process: ['steps'],
        'image-left': ['bullets', 'image'],
        'image-right': ['bullets', 'image'],
        'image-full': ['image'],
        table: ['table'],
        chart: ['chart'],
      };
      const presence: Record<string, boolean> = {
        bullets: item.bullets !== undefined,
        columns: item.columns !== undefined,
        metrics: item.metrics !== undefined,
        steps: item.steps !== undefined,
        image: item.image !== undefined,
        table: item.table !== undefined,
        chart: item.chart !== undefined,
      };
      for (const [field, present] of Object.entries(presence)) {
        if (present && !allowedByLayout[layout].includes(field)) {
          add(base + '.' + field, 'Поле ' + field + ' не используется для layout ' + layout + '.');
        }
      }

      const slide: CreatePptxSlide = {};
      if (item.layout !== undefined || layout !== 'title-content') slide.layout = layout;

      let heading: string | undefined;
      if (item.heading !== undefined) {
        const value = asTrimmed(item.heading);
        if (!value) add(base + '.heading', 'heading не может быть пустым.');
        else if (value.length > MAX_PPTX_SLIDE_HEADING) {
          add(base + '.heading', 'heading длиннее ' + MAX_PPTX_SLIDE_HEADING + ' символов.');
        } else {
          heading = value;
          slide.heading = value;
          counter.total += value.length;
        }
      }

      let subheading: string | undefined;
      if (item.subheading !== undefined) {
        const value = asTrimmed(item.subheading);
        if (!value) add(base + '.subheading', 'subheading не может быть пустым.');
        else if (value.length > MAX_PPTX_SUBHEADING_LENGTH) {
          add(base + '.subheading', 'subheading длиннее ' + MAX_PPTX_SUBHEADING_LENGTH + ' символов.');
        } else {
          subheading = value;
          slide.subheading = value;
          counter.total += value.length;
        }
      }

      let bullets: Array<string | PptxBullet> | undefined;
      if (item.bullets !== undefined) {
        bullets = parseBullets(item.bullets, base + '.bullets', add, counter);
        if (bullets && bullets.length > 0) slide.bullets = bullets;
      }

      let columns: PptxColumn[] | undefined;
      if (item.columns !== undefined) {
        columns = parseColumns(item.columns, base + '.columns', add, counter);
        if (columns && columns.length > 0) slide.columns = columns;
      }

      let metrics: PptxMetric[] | undefined;
      if (item.metrics !== undefined) {
        metrics = parseMetrics(item.metrics, base + '.metrics', add, counter);
        if (metrics && metrics.length > 0) slide.metrics = metrics;
      }

      let steps: PptxStep[] | undefined;
      if (item.steps !== undefined) {
        steps = parseSteps(item.steps, base + '.steps', add, counter);
        if (steps && steps.length > 0) slide.steps = steps;
      }

      let image: PptxImageRef | undefined;
      if (item.image !== undefined) {
        image = parseImage(item.image, base + '.image', add);
        if (image) {
          slide.image = image;
          imageCount += 1;
        }
      }

      let table: PptxTable | undefined;
      if (item.table !== undefined) {
        table = parseTable(item.table, base + '.table', add, counter);
        if (table) slide.table = table;
      }

      let chart: PptxChart | undefined;
      if (item.chart !== undefined) {
        chart = parseChart(item.chart, base + '.chart', add, counter);
        if (chart) slide.chart = chart;
      }

      if (item.notes !== undefined) {
        const value = asTrimmed(item.notes);
        if (value === null) add(base + '.notes', 'notes должен быть строкой.');
        else if (value.length > MAX_PPTX_NOTES_LENGTH) {
          add(base + '.notes', 'notes длиннее ' + MAX_PPTX_NOTES_LENGTH + ' символов.');
        } else if (value) {
          slide.notes = value;
          counter.total += value.length;
        }
      }

      if (layout === 'table' && !table) add(base + '.table', 'table обязателен для layout table.');
      if (layout === 'chart' && !chart) add(base + '.chart', 'chart обязателен для layout chart.');
      if ((layout === 'two-column' || layout === 'comparison') && (!columns || columns.length === 0)) {
        add(base + '.columns', 'columns обязателен для layout ' + layout + '.');
      }
      if (layout === 'kpi' && (!metrics || metrics.length === 0)) {
        add(base + '.metrics', 'metrics обязателен для layout kpi.');
      }
      if (layout === 'process' && (!steps || steps.length === 0)) {
        add(base + '.steps', 'steps обязателен для layout process.');
      }
      if (layout === 'section' && !heading) add(base + '.heading', 'heading обязателен для layout section.');
      if (layout === 'quote' && !heading) add(base + '.heading', 'heading обязателен для layout quote.');
      if (layout === 'image-left' || layout === 'image-right' || layout === 'image-full') {
        if (!image) add(base + '.image', 'image обязателен для layout ' + layout + '.');
        if (
          layout !== 'image-full' &&
          !heading &&
          !subheading &&
          !(bullets && bullets.length > 0)
        ) {
          add(base, 'Для layout ' + layout + ' нужен heading, subheading или bullets.');
        }
      }
      if (
        layout === 'title-content' &&
        !heading &&
        !subheading &&
        !(bullets && bullets.length > 0)
      ) {
        add(base, 'Слайд должен содержать heading, subheading или bullets.');
      }
      slides.push(slide);
    });
  }

  if (imageCount > MAX_PPTX_IMAGES) {
    add('$.slides', 'Не больше ' + MAX_PPTX_IMAGES + ' изображений на презентацию.');
  }
  if (counter.total > MAX_PPTX_TOTAL_TEXT) {
    add('$.slides', 'Суммарный текст презентации длиннее ' + MAX_PPTX_TOTAL_TEXT + ' символов.');
  }

  if (issues.length > 0 || !titleRaw || !filenameRaw || !filenameOk) {
    return { ok: false, issues };
  }
  const value: CreatePptxInput = {
    title: titleRaw,
    ...(subtitle ? { subtitle } : {}),
    filename: filenameRaw,
    ...(theme ? { theme } : {}),
    ...(brand && Object.keys(brand).length > 0 ? { brand } : {}),
    ...(cover ? { cover } : {}),
    slides,
  };
  return { ok: true, value };
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value as ArrayLike<number>);
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const part = bytes.subarray(offset, offset + chunk);
    binary += String.fromCharCode.apply(null, part as unknown as number[]);
  }
  return btoa(binary);
}

async function readDownloadBytes(data: unknown): Promise<Uint8Array | null> {
  if (!data) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(data);
  if (typeof (data as { arrayBuffer?: unknown }).arrayBuffer === 'function') {
    try {
      const buffer = await (data as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }
  return null;
}

function detectAllowedImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | null {
  const basic = detectImageMime(bytes);
  if (basic) return basic;
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

interface ResolvedImageOk {
  ok: true;
  dataUri: string;
  bytesLength: number;
  mime: string;
}
interface ResolvedImageFail {
  ok: false;
  reason: string;
}
type ResolvedImage = ResolvedImageOk | ResolvedImageFail;

export interface CreatePptxToolOptions {
  render: (input: BuildPptxInput) => Promise<Uint8Array | ArrayBuffer | ArrayLike<number>>;
  /** P1-5: обязателен для URL-картинок (соединение только по проверенному IP). */
  fetchPinnedImpl?: PinnedFetchImpl;
  resolveHosts?: (hostname: string) => Promise<string[]>;
  now?: () => number;
}

export function createPptxTool(options: CreatePptxToolOptions): ToolDefinition {
  const now = options.now ?? (() => Date.now());
  const fetchPinnedImpl = options.fetchPinnedImpl ?? null;
  const resolveHosts = options.resolveHosts ?? defaultResolveHosts;

  async function resolveAttachmentImage(ctx, attachmentId: string): Promise<ResolvedImage> {
    const { data: row, error } = await ctx.supabase
      .from('task_attachments')
      .select('id, mime_type, size_bytes, storage_path')
      .eq('id', attachmentId)
      .eq('task_id', ctx.taskId)
      .eq('workspace_id', ctx.workspaceId)
      .maybeSingle();
    if (error) return { ok: false, reason: 'не удалось проверить вложение' };
    if (!row) return { ok: false, reason: 'вложение не найдено среди вложений этой задачи' };
    const mime = String(row.mime_type ?? '').toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/gif'].includes(mime)) {
      return { ok: false, reason: 'формат вложения не поддерживается (нужен PNG, JPEG или GIF)' };
    }
    const size = Number(row.size_bytes ?? 0);
    if (Number.isFinite(size) && size > MAX_PPTX_IMAGE_BYTES) {
      return { ok: false, reason: 'изображение больше 2 МБ' };
    }
    const storagePath = typeof row.storage_path === 'string' ? row.storage_path : '';
    if (!storagePath) return { ok: false, reason: 'у вложения нет файла' };
    const { data: downloaded, error: downloadError } = await ctx.supabase.storage
      .from('task-attachments')
      .download(storagePath);
    if (downloadError || !downloaded) return { ok: false, reason: 'не удалось скачать вложение' };
    const bytes = await readDownloadBytes(downloaded);
    if (!bytes || bytes.length === 0) return { ok: false, reason: 'файл вложения пустой или нечитаемый' };
    if (bytes.length > MAX_PPTX_IMAGE_BYTES) return { ok: false, reason: 'изображение больше 2 МБ' };
    const actualMime = detectAllowedImageMime(bytes);
    if (!actualMime) return { ok: false, reason: 'содержимое не является PNG, JPEG или GIF' };
    return {
      ok: true,
      dataUri: 'data:' + actualMime + ';base64,' + bytesToBase64(bytes),
      bytesLength: bytes.length,
      mime: actualMime,
    };
  }

  async function fetchUrlImage(
    rawUrl: string,
    ctx,
    deadlineAt: number | null,
  ): Promise<ResolvedImage> {
    const fetchStarted = now();
    let current: URL;
    try {
      current = new URL(rawUrl);
    } catch {
      return { ok: false, reason: 'некорректный URL' };
    }
    for (let redirects = 0; redirects <= MAX_PPTX_REDIRECTS; redirects += 1) {
      if (current.protocol !== 'https:') return { ok: false, reason: 'разрешены только https-адреса' };
      if (current.username || current.password) {
        return { ok: false, reason: 'URL с логином/паролем не допускается' };
      }
      if (isBlockedHostname(current.hostname)) {
        return { ok: false, reason: 'локальные и приватные адреса запрещены' };
      }
      const hostCheck = await resolveValidatedHost(current.hostname, resolveHosts);
      if (!hostCheck.ok) {
        return {
          ok: false,
          reason: hostCheck.reason === 'dns_failed'
            ? 'не удалось проверить DNS домена'
            : 'домен указывает на локальный или приватный адрес',
        };
      }
      if (!fetchPinnedImpl) {
        return { ok: false, reason: 'загрузка изображений по URL недоступна' };
      }

      const totalLeft = MAX_PPTX_IMAGE_FETCH_MS - (now() - fetchStarted);
      const contextLeft = deadlineAt !== null ? deadlineAt - now() - 200 : Number.POSITIVE_INFINITY;
      const timeoutMs = Math.min(totalLeft, contextLeft);
      if (timeoutMs <= 0) return { ok: false, reason: 'таймаут загрузки изображения' };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let response: Response;
        try {
          response = await fetchPinnedImpl(
            current.toString(),
            {
              method: 'GET',
              redirect: 'manual',
              headers: { Accept: 'image/png,image/jpeg,image/gif' },
              signal: controller.signal,
            },
            hostCheck.ips,
          );
        } catch (err) {
          if (isAbortError(err)) return { ok: false, reason: 'таймаут загрузки изображения' };
          return { ok: false, reason: 'сетевая ошибка при загрузке изображения' };
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          try {
            await response.body?.cancel();
          } catch {}
          if (!location) return { ok: false, reason: 'редирект без адреса' };
          if (redirects >= MAX_PPTX_REDIRECTS) return { ok: false, reason: 'слишком много редиректов' };
          try {
            current = new URL(location, current);
          } catch {
            return { ok: false, reason: 'некорректный адрес редиректа' };
          }
          continue;
        }
        if (!response.ok) {
          try {
            await response.body?.cancel();
          } catch {}
          return { ok: false, reason: 'HTTP ' + response.status + ' при загрузке изображения' };
        }
        const contentType = String(response.headers.get('content-type') ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (!contentType.startsWith('image/')) {
          try {
            await response.body?.cancel();
          } catch {}
          return { ok: false, reason: 'ответ не является изображением' };
        }
        const contentLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > MAX_PPTX_IMAGE_BYTES) {
          try {
            await response.body?.cancel();
          } catch {}
          return { ok: false, reason: 'изображение больше 2 МБ' };
        }

        let bytes: Uint8Array;
        const body = response.body;
        if (body && typeof body.getReader === 'function') {
          const reader = body.getReader();
          const chunks: Uint8Array[] = [];
          let total = 0;
          try {
            while (true) {
              const step = await reader.read();
              if (step.done) break;
              if (step.value) {
                total += step.value.length;
                if (total > MAX_PPTX_IMAGE_BYTES) {
                  try {
                    await reader.cancel();
                  } catch {}
                  return { ok: false, reason: 'изображение больше 2 МБ' };
                }
                chunks.push(step.value);
              }
            }
          } catch (err) {
            if (isAbortError(err)) return { ok: false, reason: 'таймаут загрузки изображения' };
            return { ok: false, reason: 'ошибка чтения изображения' };
          }
          bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.length;
          }
        } else {
          try {
            bytes = new Uint8Array(await response.arrayBuffer());
          } catch (err) {
            if (isAbortError(err)) return { ok: false, reason: 'таймаут загрузки изображения' };
            return { ok: false, reason: 'ошибка чтения изображения' };
          }
          if (bytes.length > MAX_PPTX_IMAGE_BYTES) {
            return { ok: false, reason: 'изображение больше 2 МБ' };
          }
        }
        if (bytes.length === 0) return { ok: false, reason: 'пустое изображение' };
        const mime = detectAllowedImageMime(bytes);
        if (!mime) return { ok: false, reason: 'формат не поддерживается (нужен PNG, JPEG или GIF)' };
        return {
          ok: true,
          dataUri: 'data:' + mime + ';base64,' + bytesToBase64(bytes),
          bytesLength: bytes.length,
          mime,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, reason: 'слишком много редиректов' };
  }

  return {
    name: CREATE_PPTX_TOOL_NAME,
    description: CREATE_PPTX_DESCRIPTION,
    parameters: CREATE_PPTX_PARAMETERS,
    governance: 'runtime',
    quotaKind: 'board',
    execute: async (ctx, args): Promise<ToolExecutionResult> => {
      const validation = validateCreatePptxArgs(args);
      if (!validation.ok) {
        const first = validation.issues[0];
        return {
          ok: false,
          error: 'invalid_arguments',
          ...(first ? { message: first.path + ': ' + first.message } : {}),
          issues: validation.issues,
        };
      }
      const input = validation.value;
      const deadlineAt = typeof ctx.deadlineAt === 'number' ? ctx.deadlineAt : null;
      if (deadlineAt !== null && deadlineAt - now() < MIN_TOOL_BUDGET_MS) {
        return {
          ok: false,
          error: 'timeout',
          message: 'Недостаточно времени прогона для создания презентации.',
        };
      }

      const cache = new Map<string, ResolvedImage>();
      let usedImageBytes = 0;
      const resolveRef = async (ref: PptxImageRef): Promise<ResolvedImage> => {
        const key = ref.attachment_id ? 'att:' + ref.attachment_id : 'url:' + ref.url;
        const cached = cache.get(key);
        if (cached) return cached;
        const resolved = ref.attachment_id
          ? await resolveAttachmentImage(ctx, ref.attachment_id)
          : await fetchUrlImage(String(ref.url ?? ''), ctx, deadlineAt);
        cache.set(key, resolved);
        return resolved;
      };

      let logoDataUri: string | undefined;
      const logoId = input.brand?.logo_attachment_id;
      if (logoId) {
        const logo = await resolveRef({ attachment_id: logoId });
        if (!logo.ok) {
          return {
            ok: false,
            error: 'image_failed',
            message: 'Не удалось использовать логотип: ' + logo.reason + '.',
          };
        }
        usedImageBytes += logo.bytesLength;
        if (usedImageBytes > MAX_PPTX_TOTAL_IMAGES_BYTES) {
          return {
            ok: false,
            error: 'image_failed',
            message: 'Суммарный размер изображений больше 6 МБ.',
          };
        }
        logoDataUri = logo.dataUri;
      }

      let coverImageDataUri: string | undefined;
      const coverRef = input.cover?.image;
      if (coverRef) {
        const coverImage = await resolveRef(coverRef);
        if (!coverImage.ok) {
          return {
            ok: false,
            error: 'image_failed',
            message: 'Не удалось использовать изображение обложки: ' + coverImage.reason + '.',
          };
        }
        usedImageBytes += coverImage.bytesLength;
        if (usedImageBytes > MAX_PPTX_TOTAL_IMAGES_BYTES) {
          return {
            ok: false,
            error: 'image_failed',
            message: 'Суммарный размер изображений больше 6 МБ.',
          };
        }
        coverImageDataUri = coverImage.dataUri;
      }

      const slideImages: Record<number, string> = {};
      for (let index = 0; index < input.slides.length; index += 1) {
        const ref = input.slides[index].image;
        if (!ref) continue;
        const resolved = await resolveRef(ref);
        if (!resolved.ok) {
          return {
            ok: false,
            error: 'image_failed',
            message:
              'Не удалось использовать изображение (слайд ' +
              (index + 2) +
              '): ' +
              resolved.reason +
              '.',
          };
        }
        usedImageBytes += resolved.bytesLength;
        if (usedImageBytes > MAX_PPTX_TOTAL_IMAGES_BYTES) {
          return {
            ok: false,
            error: 'image_failed',
            message: 'Суммарный размер изображений больше 6 МБ.',
          };
        }
        slideImages[index] = resolved.dataUri;
      }

      if (deadlineAt !== null && deadlineAt - now() <= 0) {
        return {
          ok: false,
          error: 'timeout',
          message: 'Бюджет времени прогона исчерпан при подготовке презентации.',
        };
      }

      const renderInput: BuildPptxInput = {
        ...input,
        ...(logoDataUri ? { logoDataUri } : {}),
        ...(coverImageDataUri ? { coverImageDataUri } : {}),
        ...(Object.keys(slideImages).length > 0 ? { slideImages } : {}),
      };

      let bytes: Uint8Array;
      try {
        bytes = toBytes(await options.render(renderInput));
      } catch (err) {
        return {
          ok: false,
          error: 'tool_failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (bytes.length === 0) {
        return { ok: false, error: 'empty_document', message: 'Презентация пустая.' };
      }
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        return {
          ok: false,
          error: 'file_too_large',
          message: 'Презентация больше 10 МБ (' + bytes.length + ' байт).',
        };
      }
      if (
        !(
          bytes.length >= 4 &&
          bytes[0] === 0x50 &&
          bytes[1] === 0x4b &&
          bytes[2] === 0x03 &&
          bytes[3] === 0x04
        )
      ) {
        return {
          ok: false,
          error: 'invalid_pptx_bytes',
          message: 'Сгенерированные байты не являются pptx (нет сигнатуры PK).',
        };
      }
      const uploaded = await uploadGeneratedArtifact(ctx.supabase, {
        workspaceId: ctx.workspaceId,
        taskId: ctx.taskId,
        executionId: ctx.executionId,
        filename: input.filename,
        bytes,
        uploadedBy: ctx.uploadedBy ?? null,
      });
      if (!uploaded.ok || !uploaded.attachment) {
        return {
          ok: false,
          error: 'upload_failed',
          message: uploaded.error ?? 'Не удалось сохранить презентацию.',
        };
      }
      return {
        ok: true,
        attachment_id: uploaded.attachment.id,
        filename: uploaded.attachment.filename,
      };
    },
  };
}
