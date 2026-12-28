// ONIT-61: строгий контракт submit_result.
import { describe, it, expect } from 'vitest';
import {
  SUBMIT_RESULT_PARAMETERS,
  validateSubmitResult,
} from '../../supabase/functions/agent-runtime/submitResult';

const UUID = '11111111-1111-4111-8111-111111111111';

const validReview = () => ({
  outcome: 'review',
  summary: 'Смета готова',
  details: 'Посчитали смету и сроки.',
  metadata: { source: 'test' },
  next_owner: null,
  attachments: [{ filename: 'smeta.txt', content_text: 'нет' }],
});

describe('submit_result: схема и валидатор', () => {
  it('валидный результат маппится в AgentRunResult', () => {
    const result = validateSubmitResult({
      outcome: 'review',
      summary: ' Отчёт готов ',
      details: ' Подробности отчёта ',
      metadata: { rows: 3 },
      recommendation: 'Проверить сроки',
      attachments: [{ filename: 'report.txt', content_text: 'hello' }],
      attachment_ids: [UUID, UUID],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.result).toMatchObject({
      outcome: 'review',
      summary: 'Отчёт готов',
      details: 'Подробности отчёта',
      metadata: { rows: 3 },
      recommendation: 'Проверить сроки',
      nextOwner: null,
      attachments: [{ filename: 'report.txt', content_text: 'hello' }],
      attachmentIds: [UUID],
      claimedFiles: [],
      coerced: false,
    });
  });

  it('схема запрещает лишние ключи на корне и во вложениях', () => {
    expect(SUBMIT_RESULT_PARAMETERS.additionalProperties).toBe(false);
    expect(SUBMIT_RESULT_PARAMETERS.properties.attachments.items.additionalProperties).toBe(false);

    const result = validateSubmitResult({
      ...validReview(),
      task_id: 'ONIT-36',
      attachments: [{ filename: 'a.txt', content_text: 'x', storage_path: 'hack' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.some((i) => i.path === '$.task_id')).toBe(true);
    expect(result.issues.some((i) => i.path === '$.attachments[0].storage_path')).toBe(true);
  });

  it('review требует непустой details, handoff — next_owner, а next_owner недопустим вне handoff', () => {
    const noDetails = validateSubmitResult({ outcome: 'review', summary: 'Готово' });
    expect(noDetails.ok).toBe(false);
    if (!noDetails.ok) {
      expect(noDetails.issues.some((i) => i.path === '$.details')).toBe(true);
    }

    const noOwner = validateSubmitResult({ outcome: 'handoff', summary: 'Передать', details: 'x' });
    expect(noOwner.ok).toBe(false);
    if (!noOwner.ok) {
      expect(noOwner.issues.some((i) => i.path === '$.next_owner')).toBe(true);
    }

    const extraOwner = validateSubmitResult({ ...validReview(), next_owner: 'OtherAgent' });
    expect(extraOwner.ok).toBe(false);
    if (!extraOwner.ok) {
      expect(extraOwner.issues.some((i) => i.path === '$.next_owner')).toBe(true);
    }

    const handoff = validateSubmitResult({
      outcome: 'handoff',
      summary: 'Передать',
      details: 'Контекст',
      next_owner: 'OtherAgent',
    });
    expect(handoff.ok).toBe(true);
  });

  it('отклоняет недопустимый outcome, JSON в details и слишком длинные поля', () => {
    expect(validateSubmitResult({ outcome: 'done', summary: 'x' }).ok).toBe(false);
    const jsonDetails = validateSubmitResult({
      outcome: 'review',
      summary: 'Готово',
      details: '{"a":1}',
    });
    expect(jsonDetails.ok).toBe(false);
    const longSummary = validateSubmitResult({
      outcome: 'escalate',
      summary: 'x'.repeat(2001),
    });
    expect(longSummary.ok).toBe(false);
    const bigMeta = validateSubmitResult({
      outcome: 'escalate',
      summary: 'x',
      metadata: { blob: 'x'.repeat(9000) },
    });
    expect(bigMeta.ok).toBe(false);
  });

  it('проверяет вложения: ровно один источник, формат, имя без пути', () => {
    const multi = validateSubmitResult({
      ...validReview(),
      attachments: [{ filename: 'a.txt', content_text: 'x', source_path: 'out/a.txt' }],
    });
    expect(multi.ok).toBe(false);
    if (!multi.ok) expect(multi.issues.some((i) => i.message.includes('ровно один источник'))).toBe(true);

    const binaryText = validateSubmitResult({
      ...validReview(),
      attachments: [{ filename: 'a.xlsx', content_text: 'x' }],
    });
    expect(binaryText.ok).toBe(false);

    const badExt = validateSubmitResult({
      ...validReview(),
      attachments: [{ filename: 'a.exe', content_text: 'x' }],
    });
    expect(badExt.ok).toBe(false);

    const pathName = validateSubmitResult({
      ...validReview(),
      attachments: [{ filename: '../a.txt', content_text: 'x' }],
    });
    expect(pathName.ok).toBe(false);
  });

  it('лимит 5 файлов суммарно для attachments + attachment_ids и UUID для ids', () => {
    const six = validateSubmitResult({
      outcome: 'escalate',
      summary: 'x',
      attachments: Array.from({ length: 4 }, (_, i) => ({
        filename: `f${i}.txt`,
        content_text: 'x',
      })),
      attachment_ids: [UUID, '22222222-2222-4222-8222-222222222222'],
    });
    expect(six.ok).toBe(false);

    const badId = validateSubmitResult({ outcome: 'escalate', summary: 'x', attachment_ids: ['not-uuid'] });
    expect(badId.ok).toBe(false);
    if (!badId.ok) expect(badId.issues.some((i) => i.path === '$.attachment_ids[0]')).toBe(true);
  });

  it('metadata должен быть объектом, а не массивом/строкой', () => {
    const arr = validateSubmitResult({ outcome: 'escalate', summary: 'x', metadata: [] });
    expect(arr.ok).toBe(false);
    const str = validateSubmitResult({ outcome: 'escalate', summary: 'x', metadata: 'x' });
    expect(str.ok).toBe(false);
  });
});
