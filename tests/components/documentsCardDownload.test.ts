import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@/lib/telegramInitData', () => ({ getCurrentInitData: () => 'test-init-data' }));

import { DocumentsCard, type ServerDocument } from '@/components/desk-create/DocumentsCard';

const baseDoc = {
  file_type: 'markdown' as const,
  size_bytes: 2048,
  chunk_count: 1,
  created_at: '2026-12-28T00:00:00Z',
};

const docs: ServerDocument[] = [
  { ...baseDoc, id: 'd-1', filename: 'guide.md', status: 'ready' },
  { ...baseDoc, id: 'd-2', filename: 'broken.md', status: 'failed', error_code: 'secret_detected' },
];

function buttonTag(html: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<button[^>]*aria-label="${escaped}"[^>]*>`).exec(html);
  return match?.[0] ?? '';
}

describe('DocumentsCard: скачивание отдельного документа по клику', () => {
  it('рендерит кнопку скачивания для готового документа и блокирует failed', () => {
    const html = renderToStaticMarkup(
      React.createElement(DocumentsCard, {
        enabled: true,
        onEnabledChange: () => {},
        serverDocuments: docs,
        workspaceId: 'ws-1',
      })
    );

    const readyButton = buttonTag(html, 'Скачать guide.md');
    expect(readyButton).toContain('<button');
    expect(readyButton).not.toContain('disabled');
    expect(readyButton).toContain('type="button"');

    const failedButton = buttonTag(html, 'Скачать broken.md');
    expect(failedButton).toContain('<button');
    expect(failedButton).toContain('disabled');
  });

  it('скачивание доступно в режиме просмотра (readOnly)', () => {
    const html = renderToStaticMarkup(
      React.createElement(DocumentsCard, {
        enabled: true,
        onEnabledChange: () => {},
        serverDocuments: [docs[0]],
        workspaceId: 'ws-1',
        readOnly: true,
      })
    );

    const button = buttonTag(html, 'Скачать guide.md');
    expect(button).toContain('<button');
    expect(button).not.toContain('disabled');
  });
});
