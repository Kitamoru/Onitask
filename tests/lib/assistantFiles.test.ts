import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import {
  ASSISTANT_FILE_TOOL_DEFINITIONS,
  generateAssistantFile,
  isAssistantFileTool,
} from '../../src/lib/server/assistant/files';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function hasZipMagic(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

describe('assistant file tools', () => {
  it('exposes tool schemas for all four formats', () => {
    expect(isAssistantFileTool('create_xlsx')).toBe(true);
    expect(isAssistantFileTool('create_docx')).toBe(true);
    expect(isAssistantFileTool('create_pdf')).toBe(true);
    expect(isAssistantFileTool('create_pptx')).toBe(true);
    expect(isAssistantFileTool('create_task')).toBe(false);
    for (const name of ['create_xlsx', 'create_docx', 'create_pdf', 'create_pptx'] as const) {
      expect(ASSISTANT_FILE_TOOL_DEFINITIONS[name].name).toBe(name);
      expect(ASSISTANT_FILE_TOOL_DEFINITIONS[name].parameters.type).toBe('object');
    }
  });

  it('builds xlsx with formula-like strings stored as strings and sanitized filename', async () => {
    const res = await generateAssistantFile('create_xlsx', {
      filename: '../../Отчёт: за месяц.xlsx',
      sheets: [
        {
          name: 'Задачи',
          headers: ['ID', 'Название'],
          rows: [
            ['ONIT-1', '=SUM(A1:A2)'],
            ['ONIT-2', 42],
          ],
        },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.file.filename).toBe('Отчёт_ за месяц.xlsx');
    expect(res.file.mimeType).toContain('spreadsheetml');
    expect(hasZipMagic(res.file.bytes)).toBe(true);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.file.bytes as unknown as ArrayBuffer);
    const ws = wb.getWorksheet('Задачи');
    expect(ws).toBeTruthy();
    const cell = ws!.getRow(2).getCell(2) as any;
    expect(cell.value).toBe('=SUM(A1:A2)');
    expect(cell.formula ?? null).toBeNull();
  });

  it('rejects invalid xlsx args and excessive sheets', async () => {
    expect((await generateAssistantFile('create_xlsx', { filename: 'a.xlsx', sheets: [] })).ok).toBe(false);
    expect(
      (
        await generateAssistantFile('create_xlsx', {
          filename: 'a.xlsx',
          sheets: [{ name: 'S', rows: [['x'.repeat(400)]] }],
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await generateAssistantFile('create_xlsx', {
          filename: 'a.xlsx',
          sheets: Array.from({ length: 6 }, (_, i) => ({ name: 'S' + i, rows: [] })),
        })
      ).ok,
    ).toBe(false);
  });

  it('builds docx, pdf and pptx with valid signatures', async () => {
    const docx = await generateAssistantFile('create_docx', {
      title: 'Итоги',
      filename: 'report.docx',
      sections: [{ heading: 'Раздел', paragraphs: ['Текст'], bullets: ['Пункт'] }],
    });
    expect(docx.ok).toBe(true);
    if (docx.ok) expect(hasZipMagic(docx.file.bytes)).toBe(true);

    const pdf = await generateAssistantFile('create_pdf', {
      title: 'Итоги',
      filename: 'report.pdf',
      sections: [{ heading: 'Раздел', paragraphs: ['Текст'] }],
    });
    expect(pdf.ok).toBe(true);
    if (pdf.ok) {
      expect(String.fromCharCode(...pdf.file.bytes.slice(0, 4))).toBe('%PDF');
    }

    const pptx = await generateAssistantFile('create_pptx', {
      title: 'Презентация',
      subtitle: 'Подзаголовок',
      filename: 'deck.pptx',
      slides: [{ heading: 'Слайд 1', bullets: ['Тезис 1', 'Тезис 2'] }],
    });
    expect(pptx.ok).toBe(true);
    if (pptx.ok) expect(hasZipMagic(pptx.file.bytes)).toBe(true);
  });

  it('rejects mismatched extensions and empty content', async () => {
    const badExt = await generateAssistantFile('create_docx', {
      title: 'T',
      filename: 'file.pdf',
      sections: [{ paragraphs: ['x'] }],
    });
    expect(badExt.ok).toBe(false);
    const noTitle = await generateAssistantFile('create_pptx', {
      title: '',
      filename: 'deck.pptx',
      slides: [{ heading: 'h' }],
    });
    expect(noTitle.ok).toBe(false);
    const fontExists = readFileSync(join(process.cwd(), 'public', 'fonts', 'dejavu-sans.ttf')).length > 1024;
    expect(fontExists).toBe(true);
  });
});
