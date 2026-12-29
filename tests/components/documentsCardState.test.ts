import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@/lib/telegramInitData', () => ({ getCurrentInitData: () => 'test-init-data' }));

import { DocumentsCard, type ServerDocument } from '@/components/desk-create/DocumentsCard';

const historyDoc: ServerDocument = {
  id: 'history-doc-id',
  filename: 'history.md',
  file_type: 'markdown',
  size_bytes: 671,
  status: 'ready',
  chunk_count: 1,
  created_at: '2026-12-28T00:00:00Z',
};

function switchTag(html: string): string {
  const match = /<button[^>]*role="switch"[^>]*>/.exec(html);
  return match?.[0] ?? '';
}

function buttonByText(html: string, text: string): string {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `<button[^>]*>(?:(?!</button>)[\\s\\S])*?${escaped}(?:(?!</button>)[\\s\\S])*?</button>`
  );
  return re.exec(html)?.[0] ?? '';
}

function buttonByAriaLabel(html: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<button[^>]*aria-label="${escaped}"[^>]*>`);
  return re.exec(html)?.[0] ?? '';
}

function hasDisabledAttr(tag: string): boolean {
  return /\sdisabled(?:="")?[\s>]/.test(tag);
}

describe('DocumentsCard: выключенная KB = только чтение', () => {
  it('при enabled=false и существующем history.md тумблер выключен, документ читается, добавление и импорт заблокированы', () => {
    const html = renderToStaticMarkup(
      React.createElement(DocumentsCard, {
        enabled: false,
        onEnabledChange: () => {},
        serverDocuments: [historyDoc],
        onFilesChange: () => {},
        workspaceId: 'ws-1',
      })
    );

    expect(switchTag(html)).toContain('aria-checked="false"');
    expect(html).toContain('history.md');
    expect(html).toContain('Тумблер отключен: документы не используются в подсказках');
    const captionIdx = html.indexOf('Тумблер отключен: документы не используются в подсказках');
    const docIdx = html.indexOf('history.md');
    const archiveIdx = html.indexOf('Скачать архив');
    expect(captionIdx).toBeGreaterThan(docIdx);
    expect(captionIdx).toBeLessThan(archiveIdx);

    const download = buttonByAriaLabel(html, 'Скачать history.md');
    expect(download).toContain('<button');
    expect(hasDisabledAttr(download)).toBe(false);

    const addFile = buttonByText(html, 'Добавить файл');
    expect(addFile).toContain('<button');
    expect(hasDisabledAttr(addFile)).toBe(true);

    const importArchive = buttonByText(html, 'Загрузить архив');
    expect(importArchive).toContain('<button');
    expect(hasDisabledAttr(importArchive)).toBe(true);

    const exportArchive = buttonByText(html, 'Скачать архив');
    expect(exportArchive).toContain('<button');
    expect(hasDisabledAttr(exportArchive)).toBe(false);
  });

  it('при enabled=true тумблер включён, добавление и импорт доступны', () => {
    const html = renderToStaticMarkup(
      React.createElement(DocumentsCard, {
        enabled: true,
        onEnabledChange: () => {},
        serverDocuments: [historyDoc],
        onFilesChange: () => {},
        workspaceId: 'ws-1',
      })
    );

    expect(switchTag(html)).toContain('aria-checked="true"');
    expect(html).not.toContain('Тумблер отключен');

    const addFile = buttonByText(html, 'Добавить файл');
    expect(addFile).toContain('<button');
    expect(hasDisabledAttr(addFile)).toBe(false);

    const importArchive = buttonByText(html, 'Загрузить архив');
    expect(importArchive).toContain('<button');
    expect(hasDisabledAttr(importArchive)).toBe(false);
  });
});
