// Сохранение фрагмента Telegram при клиентском переходе (src/lib/keepHash.ts).
//
// ФАКТ (21.12.2026, логи Production): после деплоя документ получил
// auth-outcome=not_in_twa при sdkPresent=true и hadStoredInitData=false -
// фрагмент #tgWebAppData был убит нашим router.replace(), и восстановить
// initData было нечем.
//
// Тесты ВЫПОЛНЯЮТ код (чистую функцию), а не ищут текст (AGENTS.md §5).
import { describe, it, expect } from 'vitest';
import { withTelegramHash } from '../../src/lib/keepHash';

const HASH = '#tgWebAppData=query_id=AAA&user=%7B%22id%22%3A1%7D';

describe('фрагмент Telegram при переходе', () => {
  it('фрагмент добавляется к адресу - initData переживает переход', () => {
    expect(withTelegramHash('/flowboard', HASH)).toBe('/flowboard' + HASH);
  });

  it('без фрагмента адрес не меняется', () => {
    expect(withTelegramHash('/flowboard', '')).toBe('/flowboard');
  });

  it('свой фрагмент в адресе не перетирается', () => {
    expect(withTelegramHash('/flowboard#section', HASH)).toBe('/flowboard#section');
  });

  it('адрес с query-параметрами сохраняет фрагмент', () => {
    expect(withTelegramHash('/flowboard?open_task_id=t1', HASH)).toBe(
      '/flowboard?open_task_id=t1' + HASH,
    );
  });
});