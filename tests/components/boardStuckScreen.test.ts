// Экран «доска не загрузилась».
//
// Жалоба владельца (21.12.2026): «чёрный экран без надписей». Экран загрузки
// намеренно сделан без текста, поэтому застревание на нём неотличимо от
// пустоты. Этот экран гарантирует, что застревание всегда заканчивается
// сообщением и кнопками.
//
// Тест ВЫПОЛНЯЕТ код: рендерит компонент через react-dom/server (AGENTS.md §5).
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BoardStuckScreen } from '../../src/components/shared/BoardStuckScreen';

describe('экран застревания доски', () => {
  it('показывает текст, а не пустой тёмный экран', () => {
    const html = renderToStaticMarkup(React.createElement(BoardStuckScreen, { onRetry: () => {} }));

    expect(html).toContain('Доска не загрузилась');
    expect(html).toContain('Попробуйте ещё раз');
  });

  it('даёт две кнопки: повторить и перезагрузить приложение', () => {
    const html = renderToStaticMarkup(React.createElement(BoardStuckScreen, { onRetry: () => {} }));

    expect(html).toContain('Повторить');
    expect(html).toContain('Перезагрузить приложение');
    expect((html.match(/<button/g) || []).length).toBe(2);
  });
});
