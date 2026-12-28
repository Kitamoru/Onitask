// ONIT-69: переходы флага supports_tools.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nextSupportsTools } from '../../supabase/functions/agent-runtime/toolsProbe';

describe('nextSupportsTools', () => {
  it('supported → true, unsupported → false, unknown не меняет текущее', () => {
    expect(nextSupportsTools(null, 'supported')).toBe(true);
    expect(nextSupportsTools(null, 'unsupported')).toBe(false);
    expect(nextSupportsTools(null, 'unknown')).toBeNull();
    expect(nextSupportsTools(undefined, 'unknown')).toBeNull();
    expect(nextSupportsTools(undefined, 'supported')).toBe(true);
    expect(nextSupportsTools(true, 'supported')).toBe(true);
    expect(nextSupportsTools(true, 'unsupported')).toBe(false);
    expect(nextSupportsTools(false, 'supported')).toBe(true);
    expect(nextSupportsTools(false, 'unsupported')).toBe(false);
    expect(nextSupportsTools(true, 'unknown')).toBe(true);
    expect(nextSupportsTools(false, 'unknown')).toBe(false);
  });

  it('миграция 199 добавляет колонку и возвращает supports_tools в agent_runtime_pending', () => {
    const sql = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/199_agent_connectors_supports_tools.sql'),
      'utf8',
    );
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS supports_tools boolean');
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.agent_runtime_pending/);
    expect(sql).toContain('c.supports_tools');
  });
});
