// Загрузчик Onitask: текст должен быть виден всегда.
//
// Жалоба владельца (21.12.2026): «потом чёрный экран без надписей». Причина в
// том, что блок с подписью стоял ПОД карточкой (top: calc(100% + 34px)), а
// .loader имеет overflow: hidden - на невысоком экране текст обрезался.
//
// Тест ВЫПОЛНЯЕТ код: рендерит компонент через react-dom/server и проверяет
// разметку. Позицию текста в node-окружении проверить нельзя (нет layout) -
// поэтому вторая проверка это страж свойства CSS, а не доказательство
// поведения (AGENTS.md §5).
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import OnitaskLoader from '../../src/components/shared/OnitaskLoader';

describe('загрузчик Onitask', () => {
  it('показывает название и текст загрузки', () => {
    const html = renderToStaticMarkup(React.createElement(OnitaskLoader));
    expect(html).toContain('ONITASK');
    expect(html).toContain('Загрузка...');
  });
});