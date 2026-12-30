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
    // Тесты календаря и дат исходят из московского локального дня; без
    // фиксации TZ на UTC-раннере (CI) они падают, хотя проверяют верное
    // поведение. TZ передаётся в дочерний процесс до его старта (threads
    // наследуют уже инициализированный TZ процесса и не перечитывают env).
    pool: 'forks',
    env: { TZ: 'Europe/Moscow' },
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts'],
  },
});