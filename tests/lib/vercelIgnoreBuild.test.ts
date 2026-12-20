/**
 * Ignored Build Step для Vercel: собирать ли этот коммит.
 *
 * Скрипт исполняется по-настоящему (AGENTS.md §5): поднимается временный
 * git-репозиторий, в нём делаются коммиты, и запускается сам скрипт с
 * подставленным VERCEL_GIT_PREVIOUS_SHA. Проверяется код выхода, который
 * Vercel трактует так: 0 — сборка отменяется, любой другой — сборка идёт.
 */
import { describe, expect, it, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(process.cwd(), 'scripts/vercel-ignore-build.mjs');

const repos: string[] = [];

afterEach(() => {
  for (const dir of repos.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Временный репозиторий с базовым коммитом (код + журнал + типы). */
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onitask-ignore-'));
  repos.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'types'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/app.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'docs/plan.md'), '# plan\n');
  fs.writeFileSync(path.join(dir, 'types/supabase.ts'), 'export type T = 1;\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

function commit(dir: string, file: string, content: string, message: string): void {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
}

function run(dir: string, env: Record<string, string>): number {
  try {
    execFileSync('node', [SCRIPT], {
      cwd: dir,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return 0;
  } catch (err) {
    const status = (err as { status?: number | null }).status;
    return typeof status === 'number' ? status : 1;
  }
}

const BASE_ENV = { VERCEL_ENV: 'production' };

describe('vercel-ignore-build: собирать ли коммит', () => {
  it('изменился только журнал — сборку отменяем (код 0)', () => {
    const dir = makeRepo();
    const base = git(dir, ['rev-parse', 'HEAD']).trim();
    commit(dir, 'docs/plan.md', '# plan v2\n', 'docs');

    expect(run(dir, { ...BASE_ENV, VERCEL_GIT_PREVIOUS_SHA: base })).toBe(0);
  });

  it('изменились только типы — сборку отменяем (код 0)', () => {
    const dir = makeRepo();
    const base = git(dir, ['rev-parse', 'HEAD']).trim();
    commit(dir, 'types/supabase.ts', 'export type T = 2;\n', 'types');

    expect(run(dir, { ...BASE_ENV, VERCEL_GIT_PREVIOUS_SHA: base })).toBe(0);
  });

  it('изменился рантайм — собираем (код 1)', () => {
    const dir = makeRepo();
    const base = git(dir, ['rev-parse', 'HEAD']).trim();
    commit(dir, 'src/app.ts', 'export const a = 2;\n', 'code');

    expect(run(dir, { ...BASE_ENV, VERCEL_GIT_PREVIOUS_SHA: base })).toBe(1);
  });

  it('изменился и журнал, и рантайм — собираем (код 1)', () => {
    const dir = makeRepo();
    const base = git(dir, ['rev-parse', 'HEAD']).trim();
    commit(dir, 'docs/plan.md', '# plan v3\n', 'docs');
    commit(dir, 'src/app.ts', 'export const a = 3;\n', 'code');

    expect(run(dir, { ...BASE_ENV, VERCEL_GIT_PREVIOUS_SHA: base })).toBe(1);
  });

  it('нет базы (первый деплой ветки) — собираем (код 1)', () => {
    const dir = makeRepo();

    expect(run(dir, { ...BASE_ENV, VERCEL_GIT_PREVIOUS_SHA: '' })).toBe(1);
  });

  it('база не найдена в клоне — собираем (код 1, а не молча пропускаем)', () => {
    const dir = makeRepo();
    commit(dir, 'docs/plan.md', '# plan v4\n', 'docs');

    expect(run(dir, { ...BASE_ENV, VERCEL_GIT_PREVIOUS_SHA: 'deadbeef'.repeat(5) })).toBe(1);
  });

  it('preview-сборку не отменяем (код 1)', () => {
    const dir = makeRepo();
    const base = git(dir, ['rev-parse', 'HEAD']).trim();
    commit(dir, 'docs/plan.md', '# plan v5\n', 'docs');

    expect(run(dir, { VERCEL_ENV: 'preview', VERCEL_GIT_PREVIOUS_SHA: base })).toBe(1);
  });
});
