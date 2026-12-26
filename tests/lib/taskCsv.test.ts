import { describe, it, expect } from 'vitest';
import { csvEscape, parseCsv, toCsv, validateImportRow, TASK_EXPORT_HEADERS } from '@core/taskCsv';

describe('CSV сериализация/парсинг', () => {
  it('экранирует кавычки, запятые и переводы строк', () => {
    expect(csvEscape('просто')).toBe('просто');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('a"b')).toBe('"a""b"');
    expect(csvEscape('a\nb')).toBe('"a\nb"');
    expect(csvEscape(null)).toBe('');
  });

  it('round-trip: заголовки + русский текст + многострочное описание', () => {
    const rows = [
      Array.from(TASK_EXPORT_HEADERS),
      ['id-1', 'AC-1', 'Проверить "ленту", срочно', 'строка1\nстрока2', 'backlog', 'high', '', 'срочно;бекенд'],
    ];
    const csv = toCsv(rows);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(parseCsv(csv)).toEqual(rows);
  });

  it('снимает BOM и игнорирует пустые хвостовые строки', () => {
    expect(parseCsv('\uFEFFa,b\r\n1,2\r\n\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });
});

describe('validateImportRow', () => {
  it('нормализует минимальную строку с дефолтами', () => {
    const res = validateImportRow({ title: '  Задача  ' });
    expect(res).toEqual({
      ok: true,
      value: {
        title: 'Задача',
        description: null,
        column: 'backlog',
        priority: 'medium',
        deadline: null,
        tags: [],
        assignee_id: null,
        assignee_name: null,
        sprint_id: null,
        sprint_name: null,
      },
    });
  });

  it('разбирает теги из строки, дедлайн ISO и id исполнителя/спринта', () => {
    const res = validateImportRow({
      title: 'X',
      description: ' desc ',
      column: 'in_progress',
      priority: 'high',
      deadline: '2027-01-15T10:00:00Z',
      tags: '#срочно; бекенд, срочно',
      assignee_id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      assignee_name: 'Иван',
      sprint_id: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
      sprint_name: 'Спринт 1',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.description).toBe('desc');
      expect(res.value.deadline).toBe('2027-01-15T10:00:00.000Z');
      expect(res.value.tags).toEqual(['срочно', 'бекенд']);
      expect(res.value.assignee_id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      expect(res.value.sprint_id).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    }
  });

  it('отклоняет пустой title, плохие enum и битый дедлайн', () => {
    expect(validateImportRow({}).ok).toBe(false);
    expect(validateImportRow({ title: 'x', column: 'archive' }).ok).toBe(false);
    expect(validateImportRow({ title: 'x', priority: 'urgent' }).ok).toBe(false);
    expect(validateImportRow({ title: 'x', deadline: '31.12.2026' }).ok).toBe(false);
  });
});
