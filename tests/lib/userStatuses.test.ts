import { describe, expect, it } from 'vitest';
import {
  USER_STATUSES,
  formatUserStatus,
  getUserStatus,
  isUserStatusKey,
} from '@/lib/userStatuses';

describe('userStatuses', () => {
  it('exposes the six agreed statuses with emoji and label', () => {
    expect(USER_STATUSES.map((status) => status.key)).toEqual([
      'work',
      'meeting',
      'vacation',
      'sick',
      'away',
      'dnd',
    ]);
    expect(getUserStatus('vacation')).toEqual({
      key: 'vacation',
      emoji: '🏖',
      label: 'В отпуске',
    });
  });

  it('accepts only keys from the preset list', () => {
    expect(isUserStatusKey('work')).toBe(true);
    expect(isUserStatusKey('dnd')).toBe(true);
    // Значения вне CHECK profiles_status_check (миграция 152) обязаны отклоняться
    expect(isUserStatusKey('remote')).toBe(false);
    expect(isUserStatusKey('')).toBe(false);
    expect(isUserStatusKey(null)).toBe(false);
    expect(isUserStatusKey(undefined)).toBe(false);
    expect(isUserStatusKey(42)).toBe(false);
  });

  it('treats null/unknown as no status', () => {
    expect(getUserStatus(null)).toBeNull();
    expect(getUserStatus(undefined)).toBeNull();
    expect(getUserStatus('remote')).toBeNull();
    expect(formatUserStatus(null)).toBe('Не указан');
    expect(formatUserStatus('work')).toBe('💼 Работаю');
  });
});
