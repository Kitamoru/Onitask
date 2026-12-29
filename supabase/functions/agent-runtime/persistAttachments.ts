// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/persistAttachments.ts
// Загрузка файлов агента: бинарник → Storage, манифест → task_attachments.
//
// Вынесено из index.ts, который импортирует `https://esm.sh/...` и потому
// не загружается в vitest. Здесь только тип клиента (`import type` стирается
// при сборке), поэтому функцию можно вызвать в тесте с подставным клиентом
// и проверить поведение — в том числе дедуп по имени, который иначе
// пришлось бы проверять регуляркой по тексту (AGENTS.md §5).
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  ALLOWED_EXTENSIONS,
  base64ToBytes,
  EXTENSION_MIME,
  extensionOf,
  MAX_ATTACHMENTS,
  reviewAttachments,
  sanitizeFilename,
  sniffMatches,
  textToBytes,
  type RuntimeAttachmentMeta,
} from './attachments.ts';

/** Потолок забора: ровно лимит бакета task-attachments (file_size_limit). */
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
/** Таймаут одного GET. Согласовано с потолком прогона, но не занимает его. */
const ARTIFACT_FETCH_TIMEOUT_MS = 15_000;

/**
 * Собирает URL артефакта ОТ base_url коннектора, а не от модели.
 *
 * Это граница безопасности: путь приходит из недоверенного ответа (task
 * description тоже попадает в промт), поэтому единственный источник хоста —
 * настройка коннектора. Никакой схемы, никакого абсолютного пути, никакого
 * `..` (это проверяется ещё в reviewAttachments, здесь — страховка). Редиректы
 * запрещены на уровне fetch: иначе `https://drift…/redirect?to=169.254.169.254`
 * обошёл бы проверку хоста.
 *
 * Drift отдаёт файлы по схеме <base>/files/<путь в workspace> — это зафиксировано
 * пробой его инструмента deliver_file, который печатает `/v1/files/<name>`.
 */
export function resolveArtifactUrl(baseUrl: string, sourcePath: string): URL | null {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:') return null;
  if (!sourcePath || sourcePath.includes('..') || sourcePath.startsWith('/')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(sourcePath)) return null;

  const prefix = base.pathname.replace(/\/+$/, '');
  let target: URL;
  try {
    target = new URL(`${prefix}/files/${sourcePath.split('/').map(encodeURIComponent).join('/')}`, base.origin);
  } catch {
    return null;
  }
  // Хост берётся из origin коннектора, так что проверка почти формальная —
  // но она ловит неверный base_url, и стоит ноль.
  return target.host === base.host ? target : null;
}

/**
 * GET артефакта. Возвращает байты либо причину: вызывающий пишет её в
 * `attachments_failed`, поэтому текст должен быть коротким и без URL —
 * адрес может нести токен.
 */
export async function fetchArtifactBytes(
  url: URL,
  apiKey: string,
): Promise<{ bytes: Uint8Array } | { error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ARTIFACT_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: '*/*' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) return { error: `artifact fetch failed: HTTP ${res.status}` };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0) return { error: 'artifact is empty' };
    if (bytes.length > MAX_ARTIFACT_BYTES) {
      return { error: `artifact is larger than the 10MB bucket limit (${bytes.length} bytes)` };
    }
    return { bytes };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { error: `artifact fetch failed: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

export interface AttachmentIngest {
  /** Манифест для metadata терминала (тот же формат, что у MCP-пути). */
  manifest: RuntimeAttachmentMeta[];
  rejected: { filename: string; reason: string }[];
  failed: { filename: string; reason: string }[];
}

// FILE-08 (одноразовая ссылка на загрузку) удалён 2026-09-28 вместе с
// UPLOAD_URL_TTL_SECONDS. Ссылка была исправна — баг был в том, что агенту
// дали невыполнимую инструкцию: Drift получил signedUrl, вернул правильный
// storage_path, отчитался «Файл успешно загружен в Storage», а объекта в бакете
// не было. Причина не в формате URL (его чинили дважды) и не в бейте: модель
// не умеет заливать по HTTP, но предпочла это фолбэку, который сработал бы.
//
// Не возвращать minting без смены промта: одно только наличие ссылки в
// RunRequest делает заливку основным путём и воспроизводит этот же кейс.

/**
 * Кладёт файлы агента туда же, куда и MCP-путь (opsTerminalCore): бинарник →
 * Storage 'task-attachments' (приватный), манифест → task_attachments.
 *
 * source_path — штатный путь: файл создан инструментом агента в его workspace,
 * а мы забираем байты GET-ом с хоста коннектора и грузим в Storage сами.
 * content_base64 оставлен для агентов, которые файловые инструменты не имеют.
 *
 * Ветка storage_path удалена 2026-09-29 вместе с objectSizeBytes. Легитимного
 * producer'а у неё не осталось (промт путь в наш бакет не упоминает), а сама она
 * была не защитой, а дырой: объект чужой задачи того же воркспейса существует,
 * проверка проходила, и файл молча приклеивался. Теперь storage_path отвечает
 * модели тем же, что и голое имя, — claimed_files, то есть потеря видна.
 *
 * Идемпотентность retry — UNIQUE(execution_id, filename): уже загруженные
 * имена пропускаем. Ошибка на одном файле не роняет прогон: результат уже
 * получен, причина уходит проверяющему в metadata и в журнал прогона.
 */
export async function persistRunAttachments(
  supabase: SupabaseClient,
  opts: {
    workspaceId: string;
    taskId: string;
    executionId: string;
    raw: unknown;
    /** base_url коннектора: единственный источник хоста для забора файла. */
    baseUrl: string;
    /** Ключ агента — авторизация GET к его собственному API. */
    apiKey: string;
    /**
     * workers.id агента — авторство вложения. NULL (воркер не найден) оставляет
     * вложение без автора: delete_task считает такое чужим (fail-closed).
     */
    uploadedBy?: string | null;
    /**
     * Уже существующий манифест этого исполнения (например, файлы, созданные
     * инструментами и переданные через submit_result.attachment_ids).
     * Нужен для дедупа по имени и общего лимита MAX_ATTACHMENTS.
     */
    existingManifest?: RuntimeAttachmentMeta[];
  },
): Promise<AttachmentIngest> {
  const review = reviewAttachments(opts.raw);
  const existingManifest = opts.existingManifest ?? [];
  if (review.accepted.length === 0 && existingManifest.length === 0) {
    return { manifest: [], rejected: review.rejected, failed: [] };
  }

  const { data: existing } = await supabase
    .from('task_attachments')
    .select('filename')
    .eq('execution_id', opts.executionId);
  const already = new Set<string>([
    ...((existing as { filename: string }[] | null) ?? []).map((row) => row.filename),
    ...existingManifest.map((row) => row.filename),
  ]);

  const manifest: RuntimeAttachmentMeta[] = [];
  const failed: { filename: string; reason: string }[] = [];
  const maxNew = Math.max(0, MAX_ATTACHMENTS - existingManifest.length);
  let newCount = 0;

  for (const attachment of review.accepted) {
    if (already.has(attachment.filename)) continue;
    if (newCount >= maxNew) {
      review.rejected.push({
        filename: attachment.filename,
        reason: `more than ${MAX_ATTACHMENTS} files total`,
      });
      continue;
    }

    const ext = extensionOf(attachment.filename);
    const mime = EXTENSION_MIME[ext] ?? 'application/octet-stream';

    // Ветка source_path: байты забираем сами с хоста коннектора. Именно этот
    // путь снимает потолок ответа — файл любого размера, и он настоящий,
    // а не набранный моделью base64.
    let bytes: Uint8Array;
    if (attachment.source_path) {
      const url = resolveArtifactUrl(opts.baseUrl, attachment.source_path);
      if (!url) {
        failed.push({
          filename: attachment.filename,
          reason: 'source_path is not a fetchable path on the connector host',
        });
        continue;
      }
      const fetched = await fetchArtifactBytes(url, opts.apiKey);
      if ('error' in fetched) {
        failed.push({ filename: attachment.filename, reason: fetched.error });
        continue;
      }
      bytes = fetched.bytes;
      // Магия байтов — та же проверка, что и для base64: без неё переименованный
      // .exe прошёл бы под .png. Для base64 она живёт в reviewAttachments,
      // здесь файла ещё не было, поэтому проверяем сами.
      if (!sniffMatches(mime, bytes)) {
        failed.push({
          filename: attachment.filename,
          reason: `content does not match declared type: ${ext}`,
        });
        continue;
      }
    } else if (attachment.content_text) {
      // Текстовый канал: байты получаем из строки, без base64.
      bytes = textToBytes(attachment.content_text);
    } else {
      bytes = base64ToBytes(attachment.content_base64);
    }

    const storagePath = `${opts.workspaceId}/${opts.taskId}/${crypto.randomUUID().replace(/-/g, '')}.${ext}`;

    const { error: uploadError } = await supabase.storage
      .from('task-attachments')
      .upload(storagePath, bytes, { contentType: mime, upsert: false });
    if (uploadError) {
      failed.push({ filename: attachment.filename, reason: uploadError.message });
      continue;
    }

    const { error: insertError } = await supabase.from('task_attachments').insert({
      workspace_id: opts.workspaceId,
      task_id: opts.taskId,
      execution_id: opts.executionId,
      filename: attachment.filename,
      mime_type: mime,
      size_bytes: bytes.length,
      storage_path: storagePath,
      uploaded_by: opts.uploadedBy ?? null,
      author_type: 'agent',
      source: 'hosted_runtime',
    });
    if (insertError) {
      // Откат: не оставляем сироту в Storage без строки манифеста.
      await supabase.storage.from('task-attachments').remove([storagePath]);
      failed.push({ filename: attachment.filename, reason: insertError.message });
      continue;
    }

    manifest.push({
      filename: attachment.filename,
      mime_type: mime,
      size_bytes: bytes.length,
      storage_path: storagePath,
    });
    newCount += 1;
    // Имя добавляем в `already` СРАЗУ. Иначе два элемента с одинаковым именем
    // в одной пачке (например, из `attachments` и из `report`) дают вторую
    // вставку, которая ловит UNIQUE(execution_id, filename) и попадает в
    // `failed` с причиной, выглядящей как ошибка загрузки файла.
    already.add(attachment.filename);
  }

  return { manifest, rejected: review.rejected, failed };
}

/**
 * ONIT-68: загрузка артефакта, сгенерированного runtime-инструментом
 * (create_docx/xlsx/pdf/pptx), в Storage + манифест task_attachments.
 *
 * Путь в бакете строит сервер; модель называет только filename. Повторный
 * вызов с тем же filename в том же execution_id идемпотентен только при
 * совпадении байтов; если содержимое изменилось, объект перезаписывается,
 * а манифест обновляется (иначе модель получала бы старый черновик).
 */
export interface UploadGeneratedArtifactResult {
  ok: boolean;
  attachment?: RuntimeAttachmentMeta & { id: string };
  error?: string;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function uploadGeneratedArtifact(
  supabase: SupabaseClient,
  opts: {
    workspaceId: string;
    taskId: string;
    executionId: string;
    filename: string;
    bytes: Uint8Array;
    uploadedBy?: string | null;
  },
): Promise<UploadGeneratedArtifactResult> {
  const filename = sanitizeFilename(opts.filename ?? '');
  if (!filename) return { ok: false, error: 'artifact filename is empty' };
  const ext = extensionOf(filename);
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return { ok: false, error: `unsupported extension: ${ext || '—'}` };
  }
  if (!opts.bytes || opts.bytes.length === 0) {
    return { ok: false, error: 'artifact is empty' };
  }
  if (opts.bytes.length > MAX_ARTIFACT_BYTES) {
    return {
      ok: false,
      error: `artifact is larger than the 10MB bucket limit (${opts.bytes.length} bytes)`,
    };
  }
  const mime = EXTENSION_MIME[ext] ?? 'application/octet-stream';
  if (!sniffMatches(mime, opts.bytes)) {
    return { ok: false, error: `content does not match declared type: ${ext}` };
  }

  const { data: existingRow } = await supabase
    .from('task_attachments')
    .select('id, filename, mime_type, size_bytes, storage_path')
    .eq('execution_id', opts.executionId)
    .eq('filename', filename)
    .maybeSingle();
  if (existingRow) {
    const row = existingRow as Record<string, unknown>;
    const existingId = String(row.id);
    const existingFilename = String(row.filename);
    const existingPath = typeof row.storage_path === 'string' ? row.storage_path : '';
    let sameContent = false;
    if (existingPath) {
      try {
        const { data: existingData, error: downloadError } = await supabase.storage
          .from('task-attachments')
          .download(existingPath);
        if (!downloadError && existingData) {
          let existingBytes: Uint8Array | null = null;
          if (existingData instanceof Uint8Array) existingBytes = existingData;
          else if (existingData instanceof ArrayBuffer) existingBytes = new Uint8Array(existingData);
          else if (typeof existingData.arrayBuffer === 'function') {
            existingBytes = new Uint8Array(await existingData.arrayBuffer());
          }
          if (existingBytes) sameContent = bytesEqual(existingBytes, opts.bytes);
        }
      } catch {}
    }
    if (sameContent) {
      return {
        ok: true,
        attachment: {
          id: existingId,
          filename: existingFilename,
          mime_type: String(row.mime_type ?? mime),
          size_bytes: Number(row.size_bytes ?? opts.bytes.length),
          storage_path: existingPath,
        },
      };
    }
    const storagePath =
      existingPath ||
      opts.workspaceId + '/' + opts.taskId + '/' + crypto.randomUUID().replace(/-/g, '') + '.' + ext;
    const { error: overwriteError } = await supabase.storage
      .from('task-attachments')
      .upload(storagePath, opts.bytes, { contentType: mime, upsert: true });
    if (overwriteError) return { ok: false, error: overwriteError.message };
    const patch: Record<string, unknown> = {
      size_bytes: opts.bytes.length,
      mime_type: mime,
    };
    if (!existingPath) patch.storage_path = storagePath;
    const { error: updateError } = await supabase
      .from('task_attachments')
      .update(patch)
      .eq('id', existingId);
    if (updateError) return { ok: false, error: updateError.message };
    return {
      ok: true,
      attachment: {
        id: existingId,
        filename: existingFilename,
        mime_type: mime,
        size_bytes: opts.bytes.length,
        storage_path: storagePath,
      },
    };
  }

  const storagePath = `${opts.workspaceId}/${opts.taskId}/${crypto.randomUUID().replace(/-/g, '')}.${ext}`;
  const { error: uploadError } = await supabase.storage
    .from('task-attachments')
    .upload(storagePath, opts.bytes, { contentType: mime, upsert: false });
  if (uploadError) return { ok: false, error: uploadError.message };

  const { data: inserted, error: insertError } = await supabase
    .from('task_attachments')
    .insert({
      workspace_id: opts.workspaceId,
      task_id: opts.taskId,
      execution_id: opts.executionId,
      filename,
      mime_type: mime,
      size_bytes: opts.bytes.length,
      storage_path: storagePath,
      uploaded_by: opts.uploadedBy ?? null,
      author_type: 'agent',
      source: 'hosted_runtime',
    })
    .select('id')
    .single();
  if (insertError || !inserted) {
    await supabase.storage.from('task-attachments').remove([storagePath]);
    return { ok: false, error: insertError?.message ?? 'attachment insert failed' };
  }

  const id = String((inserted as Record<string, unknown>).id);
  return {
    ok: true,
    attachment: {
      id,
      filename,
      mime_type: mime,
      size_bytes: opts.bytes.length,
      storage_path: storagePath,
    },
  };
}

/**
 * Убирает runtime-артефакты прогона, которые модель не сдала в submit_result.
 * Инструменты сохраняют файл сразу (attachment_id нужен для цепочки
 * generate_image → create_pptx), но в задаче должны оставаться только финальные
 * вложения. keepFilenames защищает legacy-вложения того же исполнения.
 */
export async function cleanupUnsubmittedRuntimeAttachments(
  supabase: SupabaseClient,
  opts: {
    workspaceId: string;
    taskId: string;
    executionId: string;
    keepIds: string[];
    keepFilenames?: string[];
  },
): Promise<{ removed: number; storageFailed: number; error?: string }> {
  const keepIds = new Set((opts.keepIds ?? []).filter(Boolean));
  const keepFilenames = new Set((opts.keepFilenames ?? []).filter(Boolean));
  const { data, error } = await supabase
    .from('task_attachments')
    .select('id, filename, storage_path')
    .eq('workspace_id', opts.workspaceId)
    .eq('task_id', opts.taskId)
    .eq('execution_id', opts.executionId)
    .eq('source', 'hosted_runtime');
  if (error) return { removed: 0, storageFailed: 0, error: error.message };
  const rows = (data as Record<string, unknown>[] | null) ?? [];
  const stale = rows.filter((row) => {
    const id = String(row.id);
    const filename = String(row.filename ?? '');
    return !keepIds.has(id) && !keepFilenames.has(filename);
  });
  if (stale.length === 0) return { removed: 0, storageFailed: 0 };
  const ids = stale.map((row) => String(row.id));
  const paths = stale
    .map((row) => (typeof row.storage_path === 'string' ? row.storage_path : ''))
    .filter(Boolean);
  const { error: deleteError } = await supabase
    .from('task_attachments')
    .delete()
    .in('id', ids);
  if (deleteError) return { removed: 0, storageFailed: 0, error: deleteError.message };
  let storageFailed = 0;
  if (paths.length > 0) {
    const { error: storageError } = await supabase.storage
      .from('task-attachments')
      .remove(paths);
    if (storageError) storageFailed = paths.length;
  }
  return { removed: ids.length, storageFailed };
}

/**
 * Разрешает attachment_ids из submit_result в манифест task_attachments.
 * Fail-closed: id чужого исполнения/задачи/воркспейса или отсутствующий id
 * попадает в missing; loop возвращает это модели как ошибку аргументов.
 */
export async function resolveGeneratedAttachments(
  supabase: SupabaseClient,
  opts: {
    workspaceId: string;
    taskId: string;
    executionId: string;
    ids: string[];
  },
): Promise<{ manifest: RuntimeAttachmentMeta[]; missing: string[] }> {
  const ids = Array.from(new Set((opts.ids ?? []).filter(Boolean)));
  if (ids.length === 0) return { manifest: [], missing: [] };

  const { data, error } = await supabase
    .from('task_attachments')
    .select('id, filename, mime_type, size_bytes, storage_path')
    .eq('workspace_id', opts.workspaceId)
    .eq('task_id', opts.taskId)
    .eq('execution_id', opts.executionId)
    .in('id', ids);

  if (error) {
    console.error('[agent-runtime] resolveGeneratedAttachments failed:', error.message);
    return { manifest: [], missing: ids };
  }

  const byId = new Map<string, RuntimeAttachmentMeta>();
  for (const row of (data as Record<string, unknown>[] | null) ?? []) {
    const id = String(row.id);
    byId.set(id, {
      filename: String(row.filename),
      mime_type: String(row.mime_type),
      size_bytes: Number(row.size_bytes ?? 0),
      storage_path: String(row.storage_path),
    });
  }

  const manifest: RuntimeAttachmentMeta[] = [];
  const missing: string[] = [];
  const seenNames = new Set<string>();
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      missing.push(id);
      continue;
    }
    if (seenNames.has(row.filename)) continue;
    seenNames.add(row.filename);
    manifest.push(row);
  }
  return { manifest, missing };
}
