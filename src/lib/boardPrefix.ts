// lib/boardPrefix.ts (src/lib/boardPrefix.ts)
// Автогенерация 4-буквенного префикса доски из названия.
// Префикс используется в номерах задач (PREF-1), поэтому только A-Z,
// ровно 4 буквы; slug = префикс в нижнем регистре.

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  і: 'i', ї: 'yi', є: 'ye', ґ: 'g',
};

export const BOARD_PREFIX_LENGTH = 4;

export function transliterateBoardName(name: string): string {
  let out = '';
  for (const ch of String(name ?? '').toLowerCase()) {
    if (Object.prototype.hasOwnProperty.call(TRANSLIT, ch)) {
      out += TRANSLIT[ch];
    } else if (/[a-z]/.test(ch)) {
      out += ch;
    }
  }
  return out;
}

/** Нормализует ручной ввод пользователя: только латинские буквы, верхний регистр, ≤4. */
export function sanitizeBoardPrefixInput(raw: string): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, BOARD_PREFIX_LENGTH);
}

export function isValidBoardPrefix(raw: string): boolean {
  return /^[A-Z]{4}$/.test(String(raw ?? ''));
}

/** Предлагает 4-буквенный префикс из названия (или DESK как fallback). */
export function suggestBoardPrefix(name: string): string {
  let base = transliterateBoardName(name);
  if (!base) return 'DESK';
  if (base.length < BOARD_PREFIX_LENGTH) {
    for (const ch of 'BOARD') {
      if (base.length >= BOARD_PREFIX_LENGTH) break;
      base += ch;
    }
    while (base.length < BOARD_PREFIX_LENGTH) base += 'X';
  }
  return base.slice(0, BOARD_PREFIX_LENGTH).toUpperCase();
}

/**
 * Подбирает свободный префикс. taken содержит и slug, и task_prefix в верхнем
 * регистре (чтобы не было двух досок с одинаковым PREF-1).
 */
export function suggestAvailablePrefix(
  base: string,
  taken: Iterable<string>,
): string {
  const takenUpper = new Set(Array.from(taken, (value) => String(value ?? '').toUpperCase()));
  let normalized = sanitizeBoardPrefixInput(base);
  if (normalized.length !== BOARD_PREFIX_LENGTH) {
    normalized = suggestBoardPrefix(normalized);
  }
  if (!takenUpper.has(normalized)) return normalized;

  for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const candidate = normalized.slice(0, BOARD_PREFIX_LENGTH - 1) + ch;
    if (!takenUpper.has(candidate)) return candidate;
  }
  for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      const candidate = normalized.slice(0, BOARD_PREFIX_LENGTH - 2) + a + b;
      if (!takenUpper.has(candidate)) return candidate;
    }
  }
  return 'DESK';
}

export function boardPrefixExample(prefix: string): string {
  return `${prefix.toUpperCase()}-1`;
}
