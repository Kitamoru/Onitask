// Тест на читаемый фолбэк доставки файла (deliveryNote.ts).
//
// Проверяем поведение, а не текст исходника: «файл просили, а он не доехал» —
// единственный случай, который до сих пор был виден только в agent_runs и
// task_executions.metadata, то есть никому.
import { describe, it, expect } from 'vitest';
import {
  buildDeliveryNote,
  withDeliveryNote,
  MAX_DETAILS_LENGTH,
} from '../../supabase/functions/agent-runtime/deliveryNote';

describe('читаемый фолбэк: файл не доехал', () => {
  it('файл доставлен — повода для пометки нет', () => {
    expect(
      buildDeliveryNote({ manifestCount: 1, claimed: [], rejected: [], failed: [] }),
    ).toBeNull();
  });

  it('файлов не было и агент ничего не обещал — повода нет', () => {
    // Обычная текстовая задача: не шумим в ленте задачи.
    expect(
      buildDeliveryNote({ manifestCount: 0, claimed: [], rejected: [], failed: [] }),
    ).toBeNull();
  });

  it('названный без содержимого файл попадает в пометку', () => {
    const note = buildDeliveryNote({
      manifestCount: 0,
      claimed: ['grecheskiy_salat_otchet.xlsx'],
      rejected: [],
      failed: [],
    });

    expect(note).toContain('grecheskiy_salat_otchet.xlsx');
    expect(note).toContain('не приложил содержимое');
  });

  it('причины отказа и провала доходят до человека', () => {
    const note = buildDeliveryNote({
      manifestCount: 0,
      claimed: [],
      rejected: [{ filename: 'payload.exe', reason: 'unsupported file type: exe' }],
      failed: [{ filename: 'otchet.csv', reason: 'artifact fetch failed: HTTP 404' }],
    });

    expect(note).toContain('unsupported file type: exe');
    expect(note).toContain('HTTP 404');
    expect(note).toContain('⚠️');
  });

  it('предлагает текстовые форматы вместо недоставленного файла', () => {
    // Канал content_text поддерживает csv/txt/md, поэтому предложение честное.
    // Путь к нему — кнопка «на доработку» на ревью, а не комментарий: так
    // пользователю не нужно догадываться, как перезапустить задачу.
    const note = buildDeliveryNote({
      manifestCount: 0,
      claimed: ['отчёт.xlsx'],
      rejected: [],
      failed: [],
    });

    expect(note).toContain('CSV');
    expect(note).toContain('MD');
    expect(note).toContain('TXT');
    expect(note).toContain('на доработку');
  });
});

describe('пометка и лимит комментария', () => {
  it('пометка дописывается к результату и не выходит за лимит', () => {
    const note = buildDeliveryNote({
      manifestCount: 0,
      claimed: ['a.xlsx'],
      rejected: [],
      failed: [],
    });

    const joined = withDeliveryNote('x'.repeat(MAX_DETAILS_LENGTH), note);

    expect(joined).not.toBeNull();
    expect(joined!.length).toBeLessThanOrEqual(MAX_DETAILS_LENGTH);
    // Причина важнее результата: урезается результат, а не пометка.
    expect(joined).toContain('a.xlsx');
  });

  it('без пометки details не меняется', () => {
    expect(withDeliveryNote('текст результата', null)).toBe('текст результата');
    expect(withDeliveryNote(null, null)).toBeNull();
  });

  it('пометка без результата становится единственным содержимым', () => {
    const note = buildDeliveryNote({
      manifestCount: 0,
      claimed: ['a.xlsx'],
      rejected: [],
      failed: [],
    });

    expect(withDeliveryNote(null, note)).toBe(note);
  });
});
