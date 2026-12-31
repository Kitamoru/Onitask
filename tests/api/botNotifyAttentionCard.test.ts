import { describe, expect, it } from 'vitest';
import {
  buildTaskNotifyCard,
  type TaskCardData,
} from '../../supabase/functions/bot-notify/card';

const makeCard = (over: Partial<TaskCardData> = {}): TaskCardData => ({
  fullId: 'ONI-42',
  title: 'Починить ленту',
  description: null,
  column: 'in_progress',
  isInbox: false,
  isBlocked: false,
  priority: 'medium',
  dueDate: null,
  assigneeName: 'Иван',
  assignedByName: 'Пётр',
  workspaceHandle: 'acme',
  clarityScore: null,
  ...over,
});

const callbacks = (res: ReturnType<typeof buildTaskNotifyCard>) =>
  res.replyMarkup.inline_keyboard
    .flat()
    .map((b) => b.callback_data)
    .filter((c): c is string => Boolean(c));

describe('bot-notify card: вопрос / failed / stopped и кнопки действий (v1.4)', () => {
  it('question: заголовок, текст вопроса и кнопки Ответить/Открыть', () => {
    const res = buildTaskNotifyCard(makeCard(), 'question', {
      taskId: 't-1',
      suggestedAction: 'Какой период брать?',
    });
    expect(res.text).toContain('💬 Вопрос агента · <b>ONI-42</b>');
    expect(res.text).toContain('Агент ждёт ответа, чтобы продолжить.');
    expect(res.text).toContain('Вопрос: Какой период брать?');
    expect(callbacks(res)).toEqual(['q:a:t-1']);
    expect(res.replyMarkup.inline_keyboard.flat().some((b) => b.url?.includes('task_ONI-42'))).toBe(true);
  });

  it('question без suggested_action — человекочитаемый fallback; без task_id только открыть', () => {
    const res = buildTaskNotifyCard(makeCard(), 'question', { taskId: 't-1' });
    expect(res.text).toContain('Причина: не хватает информации, чтобы продолжить.');
    const noTask = buildTaskNotifyCard(makeCard(), 'question');
    expect(callbacks(noTask)).toEqual([]);
  });

  it('question экранирует HTML в тексте вопроса', () => {
    const res = buildTaskNotifyCard(makeCard(), 'question', {
      taskId: 't-1',
      suggestedAction: '<b>hack</b>',
    });
    expect(res.text).not.toContain('<b>hack</b>');
    expect(res.text).toContain('&lt;b&gt;hack&lt;/b&gt;');
  });

  it('failed: кнопки Повторить и Снять с агента (runId), иначе без снятия', () => {
    const res = buildTaskNotifyCard(makeCard(), 'failed', {
      taskId: 't-1',
      runId: 'run-1',
      errorText: 'Таймаут провайдера',
    });
    expect(res.text).toContain('⚠️ Агент не справился · <b>ONI-42</b>');
    expect(res.text).toContain('Ошибка: Таймаут провайдера');
    expect(callbacks(res)).toEqual(['atn:retry:t-1', 'atn:relf:run-1']);
    const noRun = buildTaskNotifyCard(makeCard(), 'failed', { taskId: 't-1' });
    expect(callbacks(noRun)).toEqual(['atn:retry:t-1']);
  });

  it('stopped: Продолжить/Снять по execution_id (fallback task_id) и текст причины', () => {
    const res = buildTaskNotifyCard(makeCard(), 'stopped', {
      taskId: 't-1',
      executionId: 'exec-1',
      stoppedByName: 'Иван',
      stopReason: 'передумал',
    });
    expect(res.text).toContain('⏹ Остановлено · <b>ONI-42</b>');
    expect(res.text).toContain('Остановил: Иван');
    expect(res.text).toContain('Причина: передумал');
    expect(callbacks(res)).toEqual(['atn:resume:exec-1', 'atn:rels:exec-1']);
    const fallback = buildTaskNotifyCard(makeCard(), 'stopped', { taskId: 't-1' });
    expect(callbacks(fallback)).toEqual(['atn:resume:t-1', 'atn:rels:t-1']);
  });

  it('decision: кнопки Ответить и Передать человеку', () => {
    const res = buildTaskNotifyCard(makeCard(), 'escalation', {
      taskId: 't-1',
      reason: 'out_of_scope',
    });
    expect(callbacks(res)).toEqual(['es:answer:t-1', 'es:handoff:t-1']);
  });

  it('checkpoint: 4 действия контрольной точки', () => {
    const res = buildTaskNotifyCard(makeCard(), 'checkpoint', { taskId: 't-1' });
    expect(callbacks(res)).toEqual([
      'cp:continue:t-1',
      'cp:accept:t-1',
      'cp:return:t-1',
      'cp:stop:t-1',
    ]);
  });

  it('escalation_resolved остаётся без действий (только открыть)', () => {
    const res = buildTaskNotifyCard(makeCard(), 'escalation_resolved', { taskId: 't-1' });
    expect(callbacks(res)).toEqual([]);
    expect(res.replyMarkup.inline_keyboard.flat()[0].text).toBe('Открыть в приложении');
  });

  it('длины новых callback_data ≤ 64 байт', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const all = [
      buildTaskNotifyCard(makeCard(), 'question', { taskId: uuid }),
      buildTaskNotifyCard(makeCard(), 'escalation', { taskId: uuid, reason: 'x' }),
      buildTaskNotifyCard(makeCard(), 'checkpoint', { taskId: uuid }),
      buildTaskNotifyCard(makeCard(), 'failed', { taskId: uuid, runId: uuid }),
      buildTaskNotifyCard(makeCard(), 'stopped', { taskId: uuid, executionId: uuid }),
    ].flatMap((r) => callbacks(r));
    for (const cb of all) expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);
  });
});
