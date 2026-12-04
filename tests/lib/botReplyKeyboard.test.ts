import { describe, it, expect } from 'vitest';
import { buildCommandReplyKeyboard } from '../../lib/bot';

describe('buildCommandReplyKeyboard', () => {
  it(
    'builds a persistent three-row keyboard for supported primary commands',
    () => {
      expect(buildCommandReplyKeyboard()).toEqual({
        keyboard: [
          [
            { text: '/task' },
            { text: '/event' },
          ],
          [
            { text: '/summary' },
            { text: '/backlog' },
          ],
          [
            { text: '/call' },
            { text: '/help' },
          ],
        ],
        resize_keyboard: true,
        is_persistent: true,
        one_time_keyboard: false,
      });
    }
  );

  it('не оставляет пустых рядов: Telegram отвергнет клавиатуру с []', () => {
    for (const row of buildCommandReplyKeyboard().keyboard ?? []) {
      expect(row.length).toBeGreaterThan(0);
    }
  });
});
