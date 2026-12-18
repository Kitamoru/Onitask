import { describe, expect, it } from 'vitest';
import {
  BOARD_UNAVAILABLE_CODE,
  boardDataErrorText,
} from '../../src/lib/boardDataError';

describe('boardDataErrorText: текст ошибки доски для пользователя', () => {
  it('код недоступности доски даёт понятный текст', () => {
    const text = boardDataErrorText(BOARD_UNAVAILABLE_CODE);
    expect(text).toBeTruthy();
    expect(text).toContain('последние загруженные задачи');
  });

  it('таймаут загрузки отличается от недоступности', () => {
    expect(boardDataErrorText('timeout_loading_boards_data')).toContain('вовремя');
  });

  it('неизвестный код не показывается пользователю как есть', () => {
    const text = boardDataErrorText('some_internal_code');
    expect(text).toBeTruthy();
    expect(text).not.toContain('some_internal_code');
  });

  it('ошибки нет — текста нет', () => {
    expect(boardDataErrorText(null)).toBeNull();
    expect(boardDataErrorText(undefined)).toBeNull();
  });
});
