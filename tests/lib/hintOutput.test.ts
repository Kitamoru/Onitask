import { describe, expect, it } from 'vitest';
import {
  extractRefs,
  isEcho,
  isGrounded,
  normalizeHint,
  normalizeOptions,
  reasonsToNullReason,
  standaloneFail,
  tokenize,
} from '../../supabase/functions/enrich-task/hintOutput';

describe('hintOutput: normalizeHint (мягкий лимит)', () => {
  it('короткий текст не меняет', () => {
    expect(normalizeHint('  График дежурств: проверь сроки  ')).toEqual({ hint: 'График дежурств: проверь сроки', truncated: false });
  });
  it('121–200 символов не обрезает и не помечает truncated', () => {
    const s = 'График дежурств: ' + 'слово '.repeat(30);
    const out = normalizeHint(s);
    expect(out.hint).toBeTruthy();
    expect(out.truncated).toBe(false);
    expect((out.hint ?? '').length).toBeLessThanOrEqual(200);
  });
  it('>200 обрезает по клаузе/слову и ставит truncated', () => {
    const s = 'График дежурств: ' + 'очень длинное описание '.repeat(20);
    const out = normalizeHint(s);
    expect(out.truncated).toBe(true);
    expect((out.hint ?? '').length).toBeLessThanOrEqual(200);
    expect((out.hint ?? '').length).toBeGreaterThanOrEqual(120);
  });
  it('пустая строка/не строка → null', () => {
    expect(normalizeHint('   ').hint).toBeNull();
    expect(normalizeHint(null).hint).toBeNull();
    expect(normalizeHint(42).hint).toBeNull();
  });
  it('снимает внешние кавычки и markdown', () => {
    expect(normalizeHint('«График дежурств: проверь сроки»').hint).toBe('График дежурств: проверь сроки');
    expect(normalizeHint('```json\nГрафик дежурств: ок\n```').hint).toBe('График дежурств: ок');
  });
});

describe('hintOutput: standalone-lint', () => {
  const topic = new Set(tokenize('График дежурств на новогодние выплаты'));
  it('принимает самодостаточную фразу', () => {
    expect(standaloneFail('График дежурств: ревьюер вернул из-за формата ответа API', topic)).toBe(false);
    expect(standaloneFail('Ревьюер спросил, где взять ключи sandbox', topic)).toBe(false);
  });
  it('отклоняет обрывок/местоимение/голый ID/строчную', () => {
    expect(standaloneFail('«не учтён формат ответа API»', topic)).toBe(true);
    expect(standaloneFail('Это требует внимания', topic)).toBe(true);
    expect(standaloneFail('ONIT-57', topic)).toBe(true);
    expect(standaloneFail('проверь сроки', topic)).toBe(true);
    expect(standaloneFail('Также учти график дежурств', topic)).toBe(true);
  });
});

describe('hintOutput: эхо и grounding', () => {
  it('эхо title/description отсекается', () => {
    expect(isEcho('Поправить опечатку в тексте лендинга', 'Поправить опечатку в тексте лендинга', null)).toBe(true);
    expect(isEcho('График дежурств: ревьюер вернул из-за формата ответа API', 'Сформировать график дежурств', 'Описание')).toBe(false);
  });
  it('извлекает ID и числа, проверяет grounding', () => {
    const refs = extractRefs('ONIT-57 «Сформировать график»: похожа на 0.87 и 2 возврата');
    expect(refs.ids).toEqual(['ONIT-57']);
    expect(refs.numbers).toEqual([0.87, 2]);
    const ctx = { allowedIds: new Set(['ONIT-57']), numbers: [0.871, 2] };
    expect(isGrounded('ONIT-57: похожа (0.87), 2 возврата', ctx)).toBe(true);
    expect(isGrounded('ONIT-999: похожа', ctx)).toBe(false);
    expect(isGrounded('ONIT-57: 99 дней', ctx)).toBe(false);
  });
});

describe('hintOutput: options/reasons', () => {
  it('normalizeOptions берёт максимум 2 строки и не падает на мусоре', () => {
    expect(normalizeOptions(null)).toEqual([]);
    expect(normalizeOptions('x')).toEqual([]);
    expect(normalizeOptions([{ text: 'a', evidence: 'comment:1' }, { text: 'b', evidence: 'history' }, { text: 'c', evidence: 'x' }])).toHaveLength(2);
  });
  it('reasonsToNullReason', () => {
    expect(reasonsToNullReason([])).toBe('model_null');
    expect(reasonsToNullReason(['rejected_echo'])).toBe('rejected_echo');
    expect(reasonsToNullReason(['rejected_echo', 'rejected_grounding'])).toBe('rejected_all');
  });
});
