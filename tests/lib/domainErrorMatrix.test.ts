import { describe, expect, it } from 'vitest';
import {
  DOMAIN_ERROR_MATRIX,
  DomainError,
  domainErrorFromBody,
  errorPolicyFor,
  invalidParams,
  quotaExceeded,
  versionConflict,
} from '@core/shared/errors';

/**
 * ONIT-96: матрица ошибок. Каждый тип имеет retryable и suggested_action;
 * неизвестный тип получает безопасный fallback по HTTP-коду.
 */
describe('матрица ошибок DomainError (ONIT-96)', () => {
  it('у каждого типа матрицы заполнены retryable и suggested_action', () => {
    const types = Object.keys(DOMAIN_ERROR_MATRIX);
    expect(types.length).toBeGreaterThan(40);

    for (const type of types) {
      const policy = DOMAIN_ERROR_MATRIX[type];
      expect(typeof policy.retryable, type).toBe('boolean');
      expect(policy.suggested_action.trim().length, type).toBeGreaterThan(10);

      const body = new DomainError(400, type, 'message').toBody();
      expect(body.type).toBe(type);
      expect(body.retryable).toBe(policy.retryable);
      expect(body.suggested_action).toBe(policy.suggested_action);
    }
  });

  it('валидация не retryable, конфликт версии — retryable, 500 — retryable', () => {
    expect(invalidParams('bad input').toBody()).toMatchObject({ retryable: false });
    expect(invalidParams('bad input').toBody().suggested_action).toMatch(/Fix/i);

    expect(versionConflict().toBody()).toMatchObject({ retryable: true });
    expect(versionConflict().toBody().suggested_action).toMatch(/Refetch/i);

    expect(errorPolicyFor('internal_error', 500).retryable).toBe(true);
    expect(errorPolicyFor('unknown_type_for_test', 400).retryable).toBe(false);
    expect(errorPolicyFor('unknown_type_for_test', 503).retryable).toBe(true);
    expect(errorPolicyFor('unknown_type_for_test', 503).suggested_action.length).toBeGreaterThan(10);
  });

  it('quota_exceeded: 422, не retryable, структурированные used/max/remaining/resets_at', () => {
    const err = quotaExceeded('Daily quota exhausted', {
      used: 500,
      max: 500,
      remaining: 0,
      resets_at: '2026-12-11T00:00:00+00:00',
      kind: 'board',
    });
    const body = err.toBody();

    expect(body).toMatchObject({
      code: 422,
      type: 'quota_exceeded',
      message: 'Daily quota exhausted',
      retryable: false,
      data: {
        used: 500,
        max: 500,
        remaining: 0,
        resets_at: '2026-12-11T00:00:00+00:00',
        kind: 'board',
      },
    });
    expect(body.suggested_action).toMatch(/resets_at/);
    expect(new DomainError(422, 'quota_exceeded', 'x').toBody().data).toBeUndefined();
  });

  it('domainErrorFromBody сохраняет поля конверта и подставляет политику', () => {
    const err = domainErrorFromBody({
      code: 429,
      type: 'request_rate_limit',
      message: 'slow down',
    });
    expect(err.retryable).toBe(true);
    expect(err.suggestedAction).toMatch(/Retry-After/);
    expect(err.toBody()).toMatchObject({
      code: 429,
      type: 'request_rate_limit',
      message: 'slow down',
      retryable: true,
    });

    const withData = domainErrorFromBody({
      code: 422,
      type: 'quota_exceeded',
      message: 'quota',
      retryable: false,
      suggested_action: 'custom',
      data: { used: 1 },
    });
    expect(withData.toBody()).toMatchObject({
      retryable: false,
      suggested_action: 'custom',
      data: { used: 1 },
    });
  });
});
