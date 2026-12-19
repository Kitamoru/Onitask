/**
 * Карточки настроек доски: контент не должен обрезаться фиксированной высотой.
 *
 * Проверяем настоящий рендер (react-dom/server) и ВЫДАННУЮ разметку, а не
 * текст исходника:
 *  - «Ориентиры времени для Story Points»: у раскрытой карточки нет
 *    фиксированного max-h в пикселях. Раньше стоял max-h-[900px], а
 *    содержимое (5 шкал × поле + выбор эталона + пояснение) выше — нижняя
 *    часть карточки обрезалась. Если константу вернут, тест упадёт.
 *  - «Привязанные чаты»: пустое состояние не упоминает «администратор
 *    доски» и по-прежнему объясняет, как привязать чат.
 *  - «Эталон команды» (Story Points): в режиме просмотра селект приглушён
 *    (disabled + opacity-40), а не выглядит белым активным полем.
 *
 * ОГРАНИЧЕНИЕ (AGENTS.md §5): серверный рендер не выполняет useEffect,
 * поэтому измеренная высота (style="max-height: Npx") в разметке
 * отсутствует, а браузерной раскладки здесь нет вообще. Тест фиксирует
 * лишь отсутствие жёсткой константы и наличие содержимого; фактическое
 * отсутствие обрезки проверяется визуально в проде.
 */
import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { StoryPointCostCard } from '@/components/desk-create/StoryPointCostCard';
import { TelegramChatsCard } from '@/components/desk-create/TelegramChatsCard';

function renderStoryPoints(enabled: boolean, disabled = false): string {
  return renderToStaticMarkup(
    React.createElement(StoryPointCostCard, {
      enabled,
      onEnabledChange: () => {},
      hoursBySp: {},
      onHoursChange: () => {},
      referenceTasks: {},
      onReferenceTaskChange: () => {},
      doneTasks: [],
      disabled,
    })
  );
}

describe('StoryPointCostCard', () => {
  it('раскрытая карточка не содержит фиксированного ограничения высоты', () => {
    const markup = renderStoryPoints(true);

    expect(markup).toContain('Эталон команды');
    expect(markup).not.toMatch(/max-h-\[\d+px\]/);
    expect(markup).not.toContain('max-h-[900px]');
  });

  it('выключенная карточка остаётся свёрнутой', () => {
    const markup = renderStoryPoints(false);

    expect(markup).toContain('max-h-0');
  });

  // Режим просмотра: селект не должен выглядеть активным. Раньше он был
  // disabled, но с белым текстом (text-text) — «Не выбрана» читалась как
  // обычное значение, и создавалось впечатление, что поле можно выбрать
  // прямо на экране просмотра. Теперь приглушён, как остальные
  // заблокированные поля (конвенция desk-ui: opacity-40).
  it('в режиме просмотра селект эталона приглушён', () => {
    const markup = renderStoryPoints(true, true);

    expect(markup).toContain('Не выбрана');
    // Именно АТРИБУТ disabled, а не слово в className (там есть
    // disabled:opacity-40 — регулярка по слову «disabled» дала бы ложное
    // срабатывание).
    expect(markup).toMatch(/<select[^>]*\sdisabled=""/);
    expect(markup).toContain('disabled:opacity-40');
  });

  it('в режиме редактирования селект эталона активен', () => {
    const markup = renderStoryPoints(true, false);

    expect(markup).toContain('Не выбрана');
    expect(markup).not.toMatch(/<select[^>]*\sdisabled=""/);
  });
});

describe('TelegramChatsCard', () => {
  it('пустое состояние объясняет привязку и не упоминает администратора', () => {
    const markup = renderToStaticMarkup(
      React.createElement(TelegramChatsCard, { chats: [] })
    );

    expect(markup).toContain('/chat');
    expect(markup).not.toContain('администратор');
  });

  it('при наличии привязок показывает чат и кнопку отвязки', () => {
    const markup = renderToStaticMarkup(
      React.createElement(TelegramChatsCard, {
        chats: [
          {
            chat_id: -1001234567890,
            title: 'Рабочий чат',
            is_active: true,
            linked_at: '2026-12-19T10:00:00.000Z',
          },
        ],
        onUnlink: () => {},
      })
    );

    expect(markup).toContain('Рабочий чат');
    expect(markup).toContain('-1001234567890');
    expect(markup).toContain('Отвязать чат');
  });
});
