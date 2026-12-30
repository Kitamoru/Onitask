#!/usr/bin/env node
/**
 * Генерация types/supabase.ts из удалённой схемы Supabase.
 *
 * Запуск:
 *   SUPABASE_PROJECT_ID=<ref> SUPABASE_ACCESS_TOKEN=<pat> npm run gen:types
 *
 * В CI значения приходят из repository secrets; в файлы репозитория токен
 * не попадает. Версия Supabase CLI закреплена, чтобы смена формата вывода
 * новой версией не давала ложный дрейф типов.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SUPABASE_CLI_VERSION = '2.109.1';
const OUTPUT_PATH = fileURLToPath(new URL('../types/supabase.ts', import.meta.url));

const projectId = (process.env.SUPABASE_PROJECT_ID ?? '').trim();
const accessToken = (process.env.SUPABASE_ACCESS_TOKEN ?? '').trim();

if (!projectId) {
  console.error('SUPABASE_PROJECT_ID не задан: укажите project ref (в CI — из secrets).');
  process.exit(1);
}
if (!accessToken) {
  console.error('SUPABASE_ACCESS_TOKEN не задан: нужен Supabase PAT с доступом к проекту.');
  process.exit(1);
}
if (!/^[a-z0-9]+$/i.test(projectId)) {
  console.error('SUPABASE_PROJECT_ID должен быть project ref (только буквы и цифры).');
  process.exit(1);
}

const args = [
  '--yes',
  `supabase@${SUPABASE_CLI_VERSION}`,
  'gen',
  'types',
  'typescript',
  '--project-id',
  projectId,
  '--schema',
  'public',
];
const options = {
  env: { ...process.env, SUPABASE_ACCESS_TOKEN: accessToken },
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
};
const result =
  process.platform === 'win32'
    ? spawnSync(['npx', ...args].join(' '), { ...options, shell: true })
    : spawnSync('npx', args, options);

if (result.error) {
  console.error('Не удалось запустить Supabase CLI:', result.error.message);
  process.exit(1);
}
if (result.status !== 0) {
  console.error(`supabase gen types завершился с ошибкой (status=${result.status})`);
  if (result.stderr) console.error(result.stderr.trim().slice(-2000));
  process.exit(result.status ?? 1);
}

const output = result.stdout.replace(/\r\n/g, '\n');
if (!output.includes('export type Database')) {
  console.error('Неожиданный вывод supabase gen types: отсутствует export type Database.');
  process.exit(1);
}

writeFileSync(OUTPUT_PATH, output, 'utf8');
console.log(`types/supabase.ts обновлён (${output.length} символов)`);
