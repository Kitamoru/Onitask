import { describe, it, expect, vi, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

const mocks = vi.hoisted(() => ({ supabase: null as any }));
vi.mock('../../lib/shared/mcpAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/shared/mcpAuth')>();
  return { ...actual, getSupabaseClient: () => mocks.supabase };
});

import { readTaskAttachment } from '../../lib/domain/agent/readTaskAttachment';
import { DomainError } from '../../lib/shared/errors';

const KEY = {
  workspaceId: 'ws-1',
  allowedTools: 'all' as const,
  canSendMessages: false,
  maxTasksPerMinute: 0,
  keyHash: 'h',
  keyAgentName: 'Agent',
  keyOwnerWorkerId: null,
  keyOwnerRole: null,
};

function setup(
  attachment: Record<string, unknown> | null,
  files: Record<string, Uint8Array>,
  options: { downloadError?: unknown; queryError?: unknown } = {},
) {
  const downloadCalls: string[] = [];
  const client = {
    from: vi.fn((table: string) => {
      const filters: Array<[string, unknown]> = [];
      const chain: any = {};
      chain.select = vi.fn(() => chain);
      chain.eq = vi.fn((key: string, value: unknown) => {
        filters.push([key, value]);
        return chain;
      });
      chain.maybeSingle = vi.fn(() => chain);
      chain.then = (resolve: (value: unknown) => unknown) => {
        if (options.queryError) {
          return Promise.resolve(resolve({ data: null, error: options.queryError }));
        }
        const rows = (attachment ? [attachment] : []).filter((row) =>
          filters.every(([key, value]) => row[key] === value),
        );
        return Promise.resolve(resolve({ data: rows[0] ?? null, error: null }));
      };
      return chain;
    }),
    storage: {
      from: vi.fn(() => ({
        download: vi.fn(async (path: string) => {
          downloadCalls.push(path);
          if (options.downloadError) return { data: null, error: options.downloadError };
          const bytes = files[path];
          if (!bytes) return { data: null, error: { message: 'not found' } };
          return { data: new Blob([bytes as unknown as BlobPart]), error: null };
        }),
      })),
    },
  };
  mocks.supabase = client;
  return { client, downloadCalls };
}

function attachment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'a1',
    task_id: 't1',
    workspace_id: 'ws-1',
    filename: 'notes.txt',
    mime_type: 'text/plain',
    size_bytes: 11,
    storage_path: 'ws-1/t1/notes.txt',
    ...overrides,
  };
}

async function makeXlsx(sheets: Array<{ name: string; rows: unknown[][] }>): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  for (const sheet of sheets) {
    const ws = wb.addWorksheet(sheet.name);
    for (const row of sheet.rows) ws.addRow(row);
  }
  const buffer = await wb.xlsx.writeBuffer();
  return new Uint8Array(buffer as ArrayBuffer);
}

async function makeZip(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

describe('read_task_attachment: text formats', () => {
  it('extracts txt/md/csv/json/log with max_chars truncation', async () => {
    const bytes = new TextEncoder().encode('Hello world, заметка');
    const { downloadCalls } = setup(attachment(), { 'ws-1/t1/notes.txt': bytes });
    const res = await readTaskAttachment({ key: KEY, attachment_id: 'a1' });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res).toMatchObject({
      filename: 'notes.txt',
      mime_type: 'text/plain',
      extraction: 'text',
      text: 'Hello world, заметка',
      truncated: false,
      warnings: ['untrusted_content'],
    });
    expect(res.notice).toContain('недоверенные');
    expect(downloadCalls).toEqual(['ws-1/t1/notes.txt']);

    const longBytes = new TextEncoder().encode('a'.repeat(700));
    setup(attachment({ filename: 'big.md', storage_path: 'p.md' }), { 'p.md': longBytes });
    const truncated = await readTaskAttachment({ key: KEY, attachment_id: 'a1', max_chars: 500 });
    expect(truncated.success).toBe(true);
    if (truncated.success) {
      expect(truncated.text).toHaveLength(500);
      expect(truncated.truncated).toBe(true);
    }

    const defaults = new TextEncoder().encode('b'.repeat(7000));
    setup(attachment({ filename: 'big.csv', storage_path: 'p.csv' }), { 'p.csv': defaults });
    const defaultCap = await readTaskAttachment({ key: KEY, attachment_id: 'a1' });
    expect(defaultCap.success && defaultCap.text.length).toBe(6000);
    expect(defaultCap.success && defaultCap.truncated).toBe(true);
  });
});

describe('read_task_attachment: xlsx', () => {
  it('extracts sheet values (no formula evaluation) and respects sheet/row limits', async () => {
    const bytes = await makeXlsx([
      {
        name: 'Data',
        rows: [
          ['Name', 'Value'],
          ['A', 10],
          ['Formula', { formula: 'SUM(B2:B2)', result: 10 }],
        ],
      },
      { name: 'Second', rows: [['X']] },
    ]);
    setup(attachment({ filename: 'report.xlsx', mime_type: 'xlsx', storage_path: 'r.xlsx' }), { 'r.xlsx': bytes });
    const res = await readTaskAttachment({ key: KEY, attachment_id: 'a1' });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.extraction).toBe('xlsx');
    expect(res.text).toContain('Лист: Data');
    expect(res.text).toContain('Name\tValue');
    expect(res.text).toContain('A\t10');
    expect(res.text).toContain('Formula\t10');
    expect(res.text).toContain('Лист: Second');
    expect(res.text).not.toContain('SUM(');
    expect(res.sheets).toEqual([
      { name: 'Data', rows: 3, columns: 2 },
      { name: 'Second', rows: 1, columns: 1 },
    ]);
    expect(res.truncated).toBe(false);

    const byName = await readTaskAttachment({ key: KEY, attachment_id: 'a1', sheet: 'second' });
    expect(byName.success && byName.text).toContain('Лист: Second');
    expect(byName.success && byName.text).not.toContain('Лист: Data');
    const byIndex = await readTaskAttachment({ key: KEY, attachment_id: 'a1', sheet: '1' });
    expect(byIndex.success && byIndex.text).toContain('Лист: Data');
    await expect(
      readTaskAttachment({ key: KEY, attachment_id: 'a1', sheet: 'Missing' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('caps at 5 sheets, 200 rows per sheet and max_chars', async () => {
    const manySheets = await makeXlsx(
      Array.from({ length: 6 }, (_, index) => ({
        name: 'S' + index,
        rows: Array.from({ length: 205 }, (_, row) => ['r' + row]),
      })),
    );
    setup(attachment({ filename: 'many.xlsx', mime_type: 'xlsx', storage_path: 'm.xlsx' }), { 'm.xlsx': manySheets });
    const res = await readTaskAttachment({ key: KEY, attachment_id: 'a1', max_chars: 12000 });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.truncated).toBe(true);
    expect(res.sheets).toHaveLength(5);
    expect(res.sheets?.[0]).toMatchObject({ name: 'S0', rows: 200, columns: 1 });
    expect(res.text.length).toBeLessThanOrEqual(12000);
  });
});

describe('read_task_attachment: docx and pptx', () => {
  it('extracts docx paragraphs with entities, tabs and line breaks', async () => {
    const bytes = await makeZip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>Привет &amp; пока</w:t></w:r><w:tab/><w:r><w:t>Tab</w:t></w:r></w:p><w:p><w:r><w:t>Второй</w:t></w:r></w:p></w:body></w:document>',
    });
    setup(attachment({ filename: 'doc.docx', mime_type: 'docx', storage_path: 'd.docx' }), { 'd.docx': bytes });
    const res = await readTaskAttachment({ key: KEY, attachment_id: 'a1' });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.extraction).toBe('docx');
    expect(res.text).toContain('Привет & пока');
    expect(res.text).toContain('Tab');
    expect(res.text).toContain('Второй');
    expect(res.text).toMatch(/Привет & пока\tTab/);
  });

  it('extracts pptx slides in numeric order', async () => {
    const bytes = await makeZip({
      'ppt/slides/slide2.xml': '<p:sld><a:t>Второй слайд</a:t></p:sld>',
      'ppt/slides/slide1.xml': '<p:sld><a:t>Первый слайд</a:t><a:t>Ещё текст</a:t></p:sld>',
    });
    setup(attachment({ filename: 'deck.pptx', mime_type: 'pptx', storage_path: 's.pptx' }), { 's.pptx': bytes });
    const res = await readTaskAttachment({ key: KEY, attachment_id: 'a1' });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.extraction).toBe('pptx');
    expect(res.text.indexOf('Слайд 1')).toBeGreaterThanOrEqual(0);
    expect(res.text.indexOf('Слайд 1')).toBeLessThan(res.text.indexOf('Слайд 2'));
    expect(res.text).toContain('Первый слайд');
    expect(res.text).toContain('Ещё текст');
    expect(res.text).toContain('Второй слайд');
  });

  it('rejects zip-bomb sized entries (>5 MB)', async () => {
    const bytes = await makeZip({
      'word/document.xml': '<w:t>' + 'a'.repeat(5 * 1024 * 1024 + 1000) + '</w:t>',
    });
    setup(attachment({ filename: 'bomb.docx', mime_type: 'docx', storage_path: 'b.docx' }), { 'b.docx': bytes });
    await expect(readTaskAttachment({ key: KEY, attachment_id: 'a1' })).rejects.toMatchObject({
      type: 'invalid_params',
      message: expect.stringContaining('too large'),
    });
  });
});

describe('read_task_attachment: limits, isolation and unsupported types', () => {
  it('rejects unsupported types with unsupported_attachment_type', async () => {
    for (const [filename, mime] of [
      ['report.pdf', 'application/pdf'],
      ['logo.png', 'image/png'],
      ['legacy.doc', 'application/msword'],
      ['archive.zip', 'application/zip'],
    ]) {
      setup(attachment({ filename, mime_type: mime, storage_path: 'f' }), {
        f: new TextEncoder().encode('%PDF-1.7 test'),
      });
      const error = await readTaskAttachment({ key: KEY, attachment_id: 'a1' }).catch((err) => err);
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ type: 'unsupported_attachment_type', code: 400 });
      expect(String(error.message)).toContain(filename);
    }
  });

  it('enforces workspace/task isolation and attachment existence', async () => {
    setup(
      attachment({ workspace_id: 'ws-2', storage_path: 'x' }),
      { x: new TextEncoder().encode('hi') },
    );
    await expect(readTaskAttachment({ key: KEY, attachment_id: 'a1' })).rejects.toMatchObject({
      type: 'invalid_params',
    });
    setup(attachment({ task_id: 't1', storage_path: 'x' }), {
      x: new TextEncoder().encode('hi'),
    });
    await expect(
      readTaskAttachment({ key: KEY, attachment_id: 'a1', task_id: 't2' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    setup(null, {});
    await expect(readTaskAttachment({ key: KEY, attachment_id: 'a1' })).rejects.toMatchObject({
      type: 'invalid_params',
    });
  });

  it('validates arguments and size before download', async () => {
    setup(attachment({ size_bytes: 11 * 1024 * 1024, storage_path: 'big' }), {
      big: new TextEncoder().encode('x'),
    });
    await expect(readTaskAttachment({ key: KEY, attachment_id: 'a1' })).rejects.toMatchObject({
      type: 'invalid_params',
    });
    setup(attachment(), { 'ws-1/t1/notes.txt': new TextEncoder().encode('ok') });
    await expect(readTaskAttachment({ key: KEY })).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      readTaskAttachment({ key: KEY, attachment_id: 'a1', max_chars: 499 }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      readTaskAttachment({ key: KEY, attachment_id: 'a1', max_chars: 12001 }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
    await expect(
      readTaskAttachment({ key: KEY, attachment_id: 'a1', sheet: 'Data' }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it('wraps storage/query errors as internal_error and rejects empty files', async () => {
    setup(attachment(), {}, { downloadError: { message: 'storage down' } });
    await expect(readTaskAttachment({ key: KEY, attachment_id: 'a1' })).rejects.toMatchObject({
      code: 500,
      type: 'internal_error',
    });
    setup(attachment({ storage_path: 'empty' }), { empty: new Uint8Array() });
    await expect(readTaskAttachment({ key: KEY, attachment_id: 'a1' })).rejects.toMatchObject({
      type: 'invalid_params',
    });
  });
});
