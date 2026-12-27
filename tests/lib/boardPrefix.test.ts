import { describe, expect, it } from 'vitest';
import {
  boardPrefixExample,
  isValidBoardPrefix,
  sanitizeBoardPrefixInput,
  suggestAvailablePrefix,
  suggestBoardPrefix,
} from '@/lib/boardPrefix';
import {
  BOARD_SETUP_MAX_CONTEXT_LENGTH,
  BOARD_SUMMARY_MAX_LENGTH,
  DEFAULT_BOARD_SETTINGS,
  buildBoardCreationPayload,
} from '@/lib/boardOnboarding';
import {
  CREATE_TASK_HIGHLIGHT_KEY,
  clearCreateTaskHighlight,
  markCreateTaskHighlight,
  readCreateTaskHighlight,
} from '@/lib/onboardingHighlight';

describe('boardPrefix: автогенерация префикса доски', () => {
  it('транслитерирует русское название и берёт 4 латинские буквы', () => {
    expect(suggestBoardPrefix('Разработка сайта')).toBe('RAZR');
    expect(suggestBoardPrefix('Маркетинг')).toBe('MARK');
    expect(suggestBoardPrefix('Product Team')).toBe('PROD');
  });

  it('дополняет короткие названия и даёт fallback', () => {
    expect(suggestBoardPrefix('Дом')).toMatch(/^[A-Z]{4}$/);
    expect(suggestBoardPrefix('HR')).toMatch(/^[A-Z]{4}$/);
    expect(suggestBoardPrefix('')).toBe('DESK');
  });

  it('санитизирует ручной ввод и валидирует ровно 4 буквы', () => {
    expect(sanitizeBoardPrefixInput('ab-12cd')).toBe('ABCD');
    expect(sanitizeBoardPrefixInput('яяя')).toBe('');
    expect(isValidBoardPrefix('RAZR')).toBe(true);
    expect(isValidBoardPrefix('RAZ')).toBe(false);
    expect(isValidBoardPrefix('RAZ1')).toBe(false);
    expect(boardPrefixExample('razr')).toBe('RAZR-1');
  });

  it('подбирает свободный префикс, учитывая slug и task_prefix', () => {
    expect(suggestAvailablePrefix('RAZR', new Set<string>())).toBe('RAZR');
    expect(suggestAvailablePrefix('RAZR', ['RAZR'])).not.toBe('RAZR');
    const next = suggestAvailablePrefix('RAZR', ['RAZR', 'RAZS']);
    expect(next).toMatch(/^[A-Z]{4}$/);
    expect(['RAZR', 'RAZS']).not.toContain(next);
  });
});

describe('boardOnboarding: payload создания доски', () => {
  it('собирает payload с саммари и флагами', () => {
    const payload = buildBoardCreationPayload({
      initData: 'init',
      name: ' Разработка ',
      prefix: 'RAZR',
      summary: '  Контекст  ',
      settings: {
        sprint_enabled: true,
        story_points_enabled: false,
        cognitive_budget_enabled: true,
        deadline_signals_enabled: true,
      },
    });
    expect(payload).toMatchObject({
      init_data: 'init',
      name: 'Разработка',
      slug: 'razr',
      workspace_context: 'Контекст',
      enable_cognitive_budget: true,
      doc_kb_enabled: false,
      story_points_config: { enabled: false, sprint_enabled: true, values: [1, 2, 3, 5, 8] },
    });
    expect(payload.deadline_signals).toEqual([
      { value: 3, label: '3 дня' },
      { value: 1, label: '1 день' },
    ]);
  });

  it('без контекста и флагов не добавляет лишние поля', () => {
    const payload = buildBoardCreationPayload({
      initData: 'init',
      name: 'Доска',
      prefix: 'RAZR',
      summary: '   ',
      settings: DEFAULT_BOARD_SETTINGS,
    });
    expect(payload.workspace_context).toBeUndefined();
    expect(payload.deadline_signals).toBeUndefined();
    expect(BOARD_SETUP_MAX_CONTEXT_LENGTH).toBe(2500);
    expect(BOARD_SUMMARY_MAX_LENGTH).toBe(1200);
  });
});

describe('onboardingHighlight: одноразовый флаг подсветки', () => {
  function memoryStore() {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
    };
  }

  it('ставится, читается и снимается', () => {
    const store = memoryStore();
    markCreateTaskHighlight('ws-1', store);
    expect(store.getItem(CREATE_TASK_HIGHLIGHT_KEY)).toBe('ws-1');
    expect(readCreateTaskHighlight(store)).toBe('ws-1');
    clearCreateTaskHighlight(store);
    expect(readCreateTaskHighlight(store)).toBeNull();
  });
});
