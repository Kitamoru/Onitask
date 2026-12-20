/**
 * Снимок доски для мгновенной отрисовки (волна В3).
 *
 * ЗАЧЕМ. Каждое открытие Telegram Mini App — это НОВЫЙ документ: WebView
 * грузит HTML, приложение поднимает React, ждёт Telegram SDK и только потом
 * получает данные доски. Пользователь в это время видит лоадеры (0,6-2 с по
 * замерам Production). Снимок последнего успешного ответа my-data позволяет
 * нарисовать доску сразу, не дожидаясь сети.
 *
 * Снимок — НЕ источник правды. Он показывается, пока идёт сетевая загрузка,
 * и заменяется её результатом. Если сеть не дала данных (degraded), снимок
 * остаётся на экране, а бейдж сообщает, что данные не обновились.
 *
 * ГДЕ ЖИВЁТ СНИМОК. Основное хранилище — sessionStorage (живёт в рамках
 * сессии WebView). Дополнительно снимок дублируется в localStorage: Telegram
 * при закрытии Mini App уничтожает WebView, и sessionStorage умирает вместе
 * с ним — тогда повторное открытие начиналось бы с нуля (ровно та проблема,
 * которую мы устраняем). localStorage переживает WebView, но и в нём снимок
 * живёт не дольше TTL (30 мин). В снимке — только карточки и метрики активной
 * доски, то есть ровно то, что и так видно на экране.
 */

/** Префикс ключа хранилища. Ключ включает id доски: снимок одной доски не
 *  показывается под именем другой (Д-9 плана). */
export const BOARD_SNAPSHOT_PREFIX = 'onitask_board_snapshot:';

/** Версия формата снимка. Несовпадение версии => снимок игнорируется. */
export const BOARD_SNAPSHOT_VERSION = 1;

/**
 * Сколько живёт снимок, мс.
 *
 * 30 минут, а не минута: Telegram закрывает Mini App и при следующем
 * открытии браузер отдаёт кэш страницы — открыть приложение через минуту
 * обычное дело, и снимок с коротким TTL успевал протухнуть (тогда доска
 * рисовалась только из сети, с чёрным окном загрузки).
 *
 * ФАКТ (20.12.2026, логи Production): при TTL 10 мин снимок в реальном
 * запуске оказался возрастом 9,2 минуты — то есть впритык к TTL, и
 * loaderMs в том документе был 1065 мс вместо обычных 200-500. Полчаса —
 * запас, при котором холодный путь (и чёрное окно) не наступает при
 * обычном ритме использования.
 *
 * Снимок — НЕ источник правды: пока он на экране, идёт сетевая загрузка,
 * которая его заменит свежими данными.
 */
export const BOARD_SNAPSHOT_TTL_MS = 1_800_000;

/** Ограничение размера снимка, байт (JSON). Больше — снимок не пишется. */
export const BOARD_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;

/** Минимальный интерфейс хранилища, нужный снимку. */
export interface SnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** Данные снимка. */
export interface BoardSnapshotData {
  /** Карточки активной доски. */
  tasks: unknown[];
  /** Метрики активной доски. */
  metrics: unknown | null;
}

/** Разобранный снимок. */
export interface BoardSnapshot {
  /** Версия формата. */
  v: number;
  /** Когда снимок сохранён, мс. */
  savedAt: number;
  /** id доски, к которой относится снимок. */
  workspaceId: string;
  /**
   * id пользователя (профиль Telegram), которому принадлежит снимок.
   *
   * Снимок лежит в localStorage - то есть переживает WebView. Без этой
   * привязки другой аккаунт Telegram на том же устройстве увидел бы
   * карточки доски, открытой предыдущим аккаунтом.
   */
  userId: string;
  /** Карточки доски. */
  tasks: unknown[];
  /** Метрики доски. */
  metrics: unknown | null;
}

/** Ключ снимка для доски. */
export function boardSnapshotKey(workspaceId: string): string {
  return `${BOARD_SNAPSHOT_PREFIX}${workspaceId}`;
}

/**
 * Разобрать снимок из строки хранилища.
 *
 * Отвергает: битый JSON, чужую версию формата, снимок другой доски,
 * просроченный (TTL) и снимок без списка карточек.
 */
export function parseBoardSnapshot(
  raw: string | null | undefined,
  workspaceId: string,
  now: number,
  ttlMs: number = BOARD_SNAPSHOT_TTL_MS,
  userId?: string,
): BoardSnapshot | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const candidate = parsed as Partial<BoardSnapshot>;
  if (candidate.v !== BOARD_SNAPSHOT_VERSION) return null;
  if (typeof candidate.savedAt !== 'number' || !Number.isFinite(candidate.savedAt)) {
    return null;
  }
  if (candidate.workspaceId !== workspaceId) return null;
  // Снимок принадлежит конкретному пользователю: чужой не показываем.
  if ((candidate.userId ?? '') !== (userId ?? '')) return null;
  if (!Array.isArray(candidate.tasks)) return null;
  // Просрочка. Снимок из «будущего» (расхождение часов) считаем свежим:
  // отбрасывать его хуже, чем показать немного старые данные.
  const age = now - candidate.savedAt;
  if (age > ttlMs) return null;
  return {
    v: candidate.v,
    savedAt: candidate.savedAt,
    workspaceId,
    userId: candidate.userId ?? '',
    tasks: candidate.tasks,
    metrics: candidate.metrics ?? null,
  };
}

/**
 * Размер строки в байтах UTF-8.
 *
 * Считать в символах нельзя: кириллица - 2 байта на символ, поэтому
 * «лимит 2 МБ» в символах превратился бы в 4 МБ на диске.
 */
export function utf8ByteLength(text: string): number {
  try {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  } catch {
    /* нет TextEncoder - считаем по символам */
  }
  return text.length;
}

/** Собрать строку снимка. null — снимок не помещается (слишком большой/битый). */
export function serializeBoardSnapshot(
  workspaceId: string,
  data: BoardSnapshotData,
  now: number,
  maxBytes: number = BOARD_SNAPSHOT_MAX_BYTES,
  userId?: string,
): string | null {
  let json: string;
  try {
    json = JSON.stringify({
      v: BOARD_SNAPSHOT_VERSION,
      savedAt: now,
      workspaceId,
      userId: userId ?? '',
      tasks: data.tasks ?? [],
      metrics: data.metrics ?? null,
    });
  } catch {
    return null;
  }
  if (utf8ByteLength(json) > maxBytes) return null;
  return json;
}

/**
 * Хранилища, в которых ищем и кладём снимок.
 *
 * sessionStorage — основное (живёт в рамках сессии WebView). localStorage —
 * резервное (переживает пересоздание WebView). Недоступное хранилище молча
 * пропускается: снимок — ускорение, а не условие работы приложения.
 */
export function resolveSnapshotStorages(): SnapshotStorage[] {
  const storages: SnapshotStorage[] = [];
  if (typeof window === 'undefined') return storages;
  try {
    const session = window.sessionStorage;
    if (session) storages.push(session);
  } catch {
    /* хранилище недоступно (приватный режим, ограничения WebView) */
  }
  try {
    const local = window.localStorage;
    if (local && !storages.includes(local)) storages.push(local);
  } catch {
    /* хранилище недоступно */
  }
  return storages;
}

/**
 * Прочитать снимок доски.
 *
 * Перебирает хранилища по порядку и берёт первый валидный снимок.
 */
export function readBoardSnapshot(
  workspaceId: string,
  options?: {
    now?: number;
    storages?: SnapshotStorage[];
    ttlMs?: number;
    /** id пользователя: снимок чужого не читается. */
    userId?: string;
  },
): BoardSnapshot | null {
  if (!workspaceId) return null;
  const now = options?.now ?? Date.now();
  const storages = options?.storages ?? resolveSnapshotStorages();
  const key = boardSnapshotKey(workspaceId);
  for (const storage of storages) {
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch {
      continue;
    }
    const snapshot = parseBoardSnapshot(raw, workspaceId, now, options?.ttlMs, options?.userId);
    if (snapshot) return snapshot;
  }
  return null;
}

/**
 * Записать снимок доски.
 *
 * Пишем во все доступные хранилища: sessionStorage (быстрый доступ в этой
 * же сессии) и localStorage (переживает пересоздание WebView). Ошибка квоты
 * не ломает приложение — снимок просто не сохранится.
 */
export function writeBoardSnapshot(
  workspaceId: string,
  data: BoardSnapshotData,
  options?: { now?: number; storages?: SnapshotStorage[]; userId?: string },
): boolean {
  if (!workspaceId) return false;
  const now = options?.now ?? Date.now();
  const json = serializeBoardSnapshot(workspaceId, data, now, BOARD_SNAPSHOT_MAX_BYTES, options?.userId);
  if (!json) return false;
  const storages = options?.storages ?? resolveSnapshotStorages();
  const key = boardSnapshotKey(workspaceId);
  let written = false;
  for (const storage of storages) {
    try {
      storage.setItem(key, json);
      written = true;
    } catch {
      /* квота или недоступность - пишем в другое хранилище */
    }
  }
  return written;
}

/** Удалить снимок доски из всех хранилищ. */
export function clearBoardSnapshot(
  workspaceId: string,
  storages?: SnapshotStorage[],
): void {
  if (!workspaceId) return;
  const list = storages ?? resolveSnapshotStorages();
  const key = boardSnapshotKey(workspaceId);
  for (const storage of list) {
    try {
      storage.removeItem?.(key);
    } catch {
      /* ничего страшного */
    }
  }
}

/** Возраст снимка, мс. null — снимка нет. */
export function boardSnapshotAgeMs(
  snapshot: BoardSnapshot | null,
  now: number = Date.now(),
): number | null {
  if (!snapshot) return null;
  return Math.max(0, now - snapshot.savedAt);
}
