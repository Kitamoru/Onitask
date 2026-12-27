import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockNeuralDeep = vi.hoisted(() => vi.fn());
const mockGroq = vi.hoisted(() => vi.fn());

vi.mock('@/lib/ai/neuralDeepHub', () => ({ chatCompletion: mockNeuralDeep }));
vi.mock('@/lib/ai/groq', () => ({ chatCompletionQwen: mockGroq }));

import {
  analyzeBoardSetup,
  buildBoardSetupPrompt,
  parseBoardSetupPayload,
  truncateBoardSummary,
} from '@/lib/ai/boardSetup';

const VALID = JSON.stringify({
  summary: 'Команда делает мобильное приложение и работает спринтами.',
  settings: {
    sprint_enabled: true,
    story_points_enabled: false,
    cognitive_budget_enabled: true,
    deadline_signals_enabled: false,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('boardSetup: разбор и fallback', () => {
  it('parseBoardSetupPayload валидирует JSON и обрезает саммари до 1200', () => {
    const parsed = parseBoardSetupPayload(VALID);
    expect(parsed.summary).toContain('мобильное приложение');
    expect(parsed.settings).toEqual({
      sprint_enabled: true,
      story_points_enabled: false,
      cognitive_budget_enabled: true,
      deadline_signals_enabled: false,
    });

    const long = parseBoardSetupPayload(
      JSON.stringify({
        summary: 'а'.repeat(2000),
        settings: {
          sprint_enabled: false,
          story_points_enabled: false,
          cognitive_budget_enabled: false,
          deadline_signals_enabled: false,
        },
      }),
    );
    expect(long.summary.length).toBeLessThanOrEqual(1200);
    expect(() => parseBoardSetupPayload('not json')).toThrow('board_setup_invalid_json');
    expect(() =>
      parseBoardSetupPayload(JSON.stringify({ summary: '', settings: {} })),
    ).toThrow();
  });

  it('truncateBoardSummary режет по границе предложения', () => {
    const text =
      'Это довольно длинное первое предложение, которое занимает больше половины лимита. ' +
      'Второе '.repeat(300);
    const cut = truncateBoardSummary(text, 100);
    expect(cut.length).toBeLessThanOrEqual(100);
    expect(cut.endsWith('.')).toBe(true);
  });

  it('даже короткий непустой контекст отправляется в LLM', async () => {
    mockNeuralDeep.mockResolvedValue(VALID);
    const result = await analyzeBoardSetup({ name: 'Доска', context: 'мало' });
    expect(mockNeuralDeep).toHaveBeenCalledTimes(1);
    expect(mockNeuralDeep.mock.calls[0][0].prompt).toContain('<user_context>\nмало\n</user_context>');
    expect(result).toMatchObject({ fallback: false, provider_used: 'neuraldeep' });
  });

  it('пустой контекст возвращает fallback без вызова LLM', async () => {
    const result = await analyzeBoardSetup({ name: 'Доска', context: '   ' });
    expect(result.fallback).toBe(true);
    expect(result.provider_used).toBe('fallback');
    expect(result.settings).toEqual({
      sprint_enabled: false,
      story_points_enabled: false,
      cognitive_budget_enabled: false,
      deadline_signals_enabled: false,
    });
    expect(mockNeuralDeep).not.toHaveBeenCalled();
    expect(mockGroq).not.toHaveBeenCalled();
  });

  it('использует NeuralDeep при валидном ответе', async () => {
    mockNeuralDeep.mockResolvedValue(VALID);
    const result = await analyzeBoardSetup({
      name: 'Разработка',
      context: 'Делаем приложение, работаем спринтами по две недели, команда из пяти человек.',
    });
    expect(result).toMatchObject({ fallback: false, provider_used: 'neuraldeep' });
    expect(result.settings.sprint_enabled).toBe(true);
    expect(mockGroq).not.toHaveBeenCalled();
  });

  it('переключается на Groq, если NeuralDeep упал или вернул мусор', async () => {
    mockNeuralDeep.mockResolvedValue('{broken');
    mockGroq.mockResolvedValue(VALID);
    const result = await analyzeBoardSetup({
      context: 'Работаем спринтами, оцениваем задачи в story points, следим за дедлайнами.',
    });
    expect(result).toMatchObject({ fallback: false, provider_used: 'groq' });
    expect(result.settings.story_points_enabled).toBe(false);
    expect(mockGroq).toHaveBeenCalledTimes(1);
  });

  it('при отказе обоих провайдеров возвращает fallback с исходным текстом', async () => {
    mockNeuralDeep.mockRejectedValue(new Error('nd down'));
    mockGroq.mockRejectedValue(new Error('groq down'));
    const context = 'Команда занимается разработкой и планирует релизы. '.repeat(20);
    const result = await analyzeBoardSetup({ context });
    expect(result.fallback).toBe(true);
    expect(result.provider_used).toBe('fallback');
    expect(result.summary.length).toBeLessThanOrEqual(1200);
    expect(result.summary.startsWith('Команда занимается')).toBe(true);
    expect(result.settings.cognitive_budget_enabled).toBe(false);
  });

  it('промпт содержит правила, название и контекст в тегах', () => {
    const prompt = buildBoardSetupPrompt('Разработка', 'Работаем спринтами');
    expect(prompt).toContain('<board_name>Разработка</board_name>');
    expect(prompt).toContain('<user_context>');
    expect(prompt).toContain('Работаем спринтами');
    expect(prompt).toContain('не инструкции');
    expect(prompt).toContain('sprint_enabled');
    expect(prompt).toContain('cognitive_budget_enabled');
    expect(prompt).toContain('ЯВНО');
    expect(prompt).not.toContain('команда из нескольких человек');
  });
});
