import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROTOCOL_VERSION,
  LATEST_SUPPORTED_PROTOCOL_VERSION,
  formatToolCallResult,
  negotiateInitializeProtocol,
  negotiateProtocolVersion,
} from '@core/shared/mcpProtocol';

describe('mcpProtocol: согласование версии', () => {
  it('без заголовка используется версия по умолчанию', () => {
    const result = negotiateProtocolVersion(null);
    expect(result).toEqual({
      version: DEFAULT_PROTOCOL_VERSION,
      requested: null,
      supported: true,
    });
  });

  it('поддерживаемый заголовок возвращается как есть', () => {
    const result = negotiateProtocolVersion('2025-06-18');
    expect(result.version).toBe('2025-06-18');
    expect(result.supported).toBe(true);
  });

  it('неподдерживаемый заголовок помечается supported=false', () => {
    const result = negotiateProtocolVersion('2020-01-01');
    expect(result.version).toBe(DEFAULT_PROTOCOL_VERSION);
    expect(result.requested).toBe('2020-01-01');
    expect(result.supported).toBe(false);
  });

  it('initialize: версия из тела важнее заголовка', () => {
    const header = negotiateProtocolVersion('2025-03-26');
    const result = negotiateInitializeProtocol(header, '2025-06-18');
    expect(result.version).toBe('2025-06-18');
    expect(result.requested).toBe('2025-06-18');
    expect(result.supported).toBe(true);
  });

  it('initialize: неподдерживаемая версия из тела → новейшая поддерживаемая', () => {
    const header = negotiateProtocolVersion(null);
    const result = negotiateInitializeProtocol(header, '2026-07-28');
    expect(result.version).toBe(LATEST_SUPPORTED_PROTOCOL_VERSION);
    expect(result.requested).toBe('2026-07-28');
    expect(result.supported).toBe(false);
  });

  it('initialize: без тела действует заголовок', () => {
    const header = negotiateProtocolVersion('2025-06-18');
    const result = negotiateInitializeProtocol(header, undefined);
    expect(result).toEqual(header);
  });

  it('initialize: пустое или нестроковое тело игнорируется', () => {
    const header = negotiateProtocolVersion('2025-06-18');
    expect(negotiateInitializeProtocol(header, '   ')).toEqual(header);
    expect(negotiateInitializeProtocol(header, 20250618)).toEqual(header);
  });
});

describe('mcpProtocol: formatToolCallResult', () => {
  const result = { success: true, value: 42 };

  it('2025-03-26 — только компактный text JSON, без structuredContent', () => {
    const payload = formatToolCallResult(result, '2025-03-26', true);
    expect(payload.structuredContent).toBeUndefined();
    expect(payload.content).toEqual([
      { type: 'text', text: JSON.stringify(result) },
    ]);
  });

  it('2025-06-18 с outputSchema — только structuredContent', () => {
    const payload = formatToolCallResult(result, '2025-06-18', true);
    expect(payload.structuredContent).toEqual(result);
    expect(payload.content).toEqual([]);
  });

  it('2025-06-18 без outputSchema — text fallback без structuredContent', () => {
    const payload = formatToolCallResult(result, '2025-06-18', false);
    expect(payload.structuredContent).toBeUndefined();
    expect(payload.content).toEqual([
      { type: 'text', text: JSON.stringify(result) },
    ]);
  });
});
