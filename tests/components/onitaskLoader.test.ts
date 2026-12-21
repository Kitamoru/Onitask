// Загрузчик Onitask: в карточке только логотип.
//
// Жалоба владельца (21.12.2026): «Убери надписи onitask и загрузка,
// проблему не решают, но выглядят плохо», затем «Точки убери, их раньше
// не было». В карточке загрузчика не должно быть ни надписей, ни точек.
//
// Тест ВЫПОЛНЯЕТ код: рендерит компонент через react-dom/server и проверяет
// разметку (AGENTS.md §5). Второй блок - страж CSS: он ловит возврат
// удалённых правил, но сам по себе поведение не доказывает.
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import OnitaskLoader from '../../src/components/shared/OnitaskLoader';

describe('загрузчик Onitask', () => {
  it('не показывает надписи ONITASK и «Загрузка...»', () => {
    const html = renderToStaticMarkup(React.createElement(OnitaskLoader));
    expect(html).not.toContain('ONITASK');
    expect(html).not.toContain('Загрузка...');
  });

  it('не показывает точки-индикатор', () => {
    const html = renderToStaticMarkup(React.createElement(OnitaskLoader));
    // Точки рисовались тремя <span> внутри блока .dots - в разметке их
    // больше нет.
    expect((html.match(/<span/g) || []).length).toBe(0);
  });

  it('остаётся загрузчиком: статус и логотип на месте', () => {
    const html = renderToStaticMarkup(React.createElement(OnitaskLoader));
    expect(html).toContain('role="status"');
    expect(html).toContain('<svg');
  });
});

describe('стили загрузчика', () => {
  it('правил надписей и точек больше нет (страж CSS, а не доказательство поведения)', () => {
    const cssPath = fileURLToPath(
      new URL('../../src/components/shared/OnitaskLoader.module.css', import.meta.url),
    );
    // Комментарии выбрасываем: в них правило упоминается как «было раньше».
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const selector of ['brand', 'loadingText', 'dots', 'dot', 'status']) {
      expect(css).not.toMatch(new RegExp('\\.' + selector + '\\s*\\{'));
    }
  });
});
