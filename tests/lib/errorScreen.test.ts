import { describe, expect, it } from 'vitest';
import { isChunkLoadError } from '../../src/components/shared/ErrorScreen';

describe('isChunkLoadError', () => {
  const mk = (name: string, message: string) => Object.assign(new Error(message), { name });

  it('узнаёт устаревшие чанки после деплоя', () => {
    expect(isChunkLoadError(mk('ChunkLoadError', 'Loading chunk 123 failed.'))).toBe(true);
    expect(isChunkLoadError(mk('Error', 'Failed to fetch dynamically imported module: /_next/x.js'))).toBe(true);
    expect(isChunkLoadError(mk('TypeError', 'error loading dynamically imported module'))).toBe(true);
  });

  it('обычные ошибки не считает чанками', () => {
    expect(isChunkLoadError(mk('TypeError', "Cannot read properties of undefined (reading 'next_cursor')"))).toBe(false);
  });
});
