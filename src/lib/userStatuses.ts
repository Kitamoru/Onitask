/**
 * Пользовательские статусы участника (общие на все доски).
 *
 * Единственный источник правды: UI (настройки + карточка участника),
 * API-валидация и CHECK `profiles_status_check` в миграции 152 обязаны
 * совпадать. Добавляя статус, добавьте его и в CHECK.
 */

export type UserStatusKey =
  | 'work'
  | 'meeting'
  | 'vacation'
  | 'sick'
  | 'away'
  | 'dnd';

export interface UserStatus {
  key: UserStatusKey;
  emoji: string;
  label: string;
}

export const USER_STATUSES: readonly UserStatus[] = [
  { key: 'work', emoji: '💼', label: 'Работаю' },
  { key: 'meeting', emoji: '🤝', label: 'На встрече' },
  { key: 'vacation', emoji: '🏖', label: 'В отпуске' },
  { key: 'sick', emoji: '🤒', label: 'Больничный' },
  { key: 'away', emoji: '🕐', label: 'Отошёл' },
  { key: 'dnd', emoji: '⛔', label: 'Не беспокоить' },
] as const;

const BY_KEY = new Map<string, UserStatus>(USER_STATUSES.map((status) => [status.key, status]));

/** Принимает ли значение статус из справочника. `null`/`undefined` — не статус. */
export function isUserStatusKey(value: unknown): value is UserStatusKey {
  return typeof value === 'string' && BY_KEY.has(value);
}

/** Статус по ключу или null — для значений, пришедших из БД. */
export function getUserStatus(value: string | null | undefined): UserStatus | null {
  if (!value) return null;
  return BY_KEY.get(value) ?? null;
}

/** «💼 Работаю» — для строки настроек. */
export function formatUserStatus(value: string | null | undefined): string {
  const status = getUserStatus(value);
  return status ? `${status.emoji} ${status.label}` : 'Не указан';
}
