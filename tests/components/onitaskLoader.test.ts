// Загрузчик Onitask: надписей в нём быть не должно.
//
// Жалоба владельца (21.12.2026): «Убери надписи onitask и загрузка,
// проблему не решают, но выглядят плохо». В карточке загрузчика остались
// только логотип и анимированные точки индикатора.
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

  it('остаётся индикатором загрузки: статус, логотип и три точки', () => {
    const html = renderToStaticMarkup(React.createElement(OnitaskLoader));
    expect(html).toContain('role="status"');
    expect(html).toContain('<svg');
    expect((html.match(/<span/g) || []).length).toBe(3);
  });
});

describe('стили загрузчика', () => {
  it('правил надписей больше нет (страж CSS, а не доказательство поведения)', () => {
    const cssPath = fileURLToPath(
      new URL('../../src/components/shared/OnitaskLoader.module.css', import.meta.url),
    );
    // Комментарии выбрасываем: в них правило упоминается как «было раньше».
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/\.brand\s*\{/);
    expect(css).not.toMatch(/\.loadingText\s*\{/);
    // Индикатор не должен выходить за карточку, которую режет overflow: hidden.
    const rules = css.match(/\.status\s*\{[^}]*\}/g) || [];
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule).not.toMatch(/top:\s*calc\(100%/);
    }
  });
});
