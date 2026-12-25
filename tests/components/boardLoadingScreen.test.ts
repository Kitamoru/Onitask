// Экран загрузки доски = глобальный оверлей.
//
// Жалоба владельца: приложение «моргает» при открытии. Один из источников —
// смена картинки: глобальный оверлей снимается, а доска показывает СВОЙ
// полноэкранный загрузчик с другим лоадером и надписями.
//
// Тест ВЫПОЛНЯЕТ код: рендерит компонент через react-dom/server (AGENTS.md §5).
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BoardLoadingScreen } from '../../src/components/shared/BoardLoadingScreen';
import { GlobalLoader } from '../../src/components/shared/GlobalLoader';
import { GlobalLoaderVisibleContext } from '../../src/components/shared/GlobalLoaderContext';

describe('экран загрузки доски', () => {
  it('выглядит точно так же, как глобальный оверлей', () => {
    const board = renderToStaticMarkup(React.createElement(BoardLoadingScreen));
    const global = renderToStaticMarkup(React.createElement(GlobalLoader, { ready: false }));

    expect(board).toBe(global);
  });

  it('это полноэкранный оверлей с фирменным загрузчиком', () => {
    const html = renderToStaticMarkup(React.createElement(BoardLoadingScreen));

    expect(html).toContain('z-[9999]');
    expect(html).toContain('role="status"');
    expect(html).toContain('<svg');
  });

  it('не возвращает прежний экран с надписями «Онитаск» / «Загрузка доски…»', () => {
    const html = renderToStaticMarkup(React.createElement(BoardLoadingScreen));

    expect(html).not.toContain('Онитаск');
    expect(html).not.toContain('Загрузка доски');
  });

  it('не рисует второй оверлей, пока AuthLoader уже показывает глобальный', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        GlobalLoaderVisibleContext.Provider,
        { value: true },
        React.createElement(BoardLoadingScreen),
      ),
    );

    expect(html).toBe('');
  });

  it('после снятия глобального оверлея снова показывает загрузчик', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        GlobalLoaderVisibleContext.Provider,
        { value: false },
        React.createElement(BoardLoadingScreen),
      ),
    );

    expect(html).toContain('z-[9999]');
  });
});
