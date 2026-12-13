import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

export default defineConfig({
  // JSX в тестах — как в приложении: автоматический рантайм (Next.js так же
  // компилирует .tsx). Иначе компонент без `import React` падает с
  // «React is not defined» при серверном рендере.
  esbuild: { jsx: 'automatic' },
  resolve: {
        alias: {
      '@': resolve(__dirname, 'src'),
      '@core': resolve(__dirname, 'lib'),
      '@lib': resolve(__dirname, 'src/lib'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts'],
  },
});