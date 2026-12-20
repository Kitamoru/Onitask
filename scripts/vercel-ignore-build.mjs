#!/usr/bin/env node
// Vercel Ignored Build Step: решаем, собирать ли этот коммит.
//
// ЗАЧЕМ. Каждая сборка получает свой SHA (вшитый в HTML). Уже открытая
// страница сверяет свой SHA с серверным и, если они разошлись, перезагружает
// себя целиком (src/lib/reloadBootstrap.ts). Деплой, который ничего не менял в
// приложении (журнал, типы), всё равно меняет SHA — и пользователь видит
// «приложение загрузилось второй раз». Поэтому коммиты, которые трогают
// только docs/ и types/, сборку отменяют: SHA не меняется, страница не
// перезагружается.
//
// КОДЫ ВЫХОДА (документация Vercel): 0 — сборка ОТМЕНЯЕТСЯ, любой другой —
// сборка идёт. Значит любая неопределённость (нет базы, ошибка git, не
// production) обязана вести к exit 1: скрипт «падает в сторону сборки».
//
// БАЗА СРАВНЕНИЯ — НЕ HEAD^. Это SHA последнего УСПЕШНОГО деплоя ветки
// (VERCEL_GIT_PREVIOUS_SHA). Сравнение с HEAD^ опасно: Vercel собирает только
// последний коммит пуша, поэтому docs-only коммит поверх кодового привёл бы к
// тому, что код не задеплоится вообще.
//
// Отменяем сборку только для production (VERCEL_ENV=production): preview-сборки
// не трогаем — они идут по каждому коммиту.
import { execFileSync } from 'node:child_process';

const ENV = (process.env.VERCEL_ENV ?? '').trim();
const BASE = (process.env.VERCEL_GIT_PREVIOUS_SHA ?? '').trim();

if (ENV !== 'production') {
  console.log('[ignore-build] среда ' + (ENV || 'неизвестна') + ' — не production, собираем');
  process.exit(1);
}

if (!BASE) {
  console.log('[ignore-build] нет VERCEL_GIT_PREVIOUS_SHA (первый деплой ветки) — собираем');
  process.exit(1);
}

try {
  execFileSync(
    'git',
    ['diff', '--quiet', BASE, 'HEAD', '--', '.', ':(exclude)docs/**', ':(exclude)types/**'],
    { stdio: 'ignore' },
  );
} catch (err) {
  // git diff --quiet: 0 — разницы нет, 1 — разница есть, иначе — ошибка.
  const status = typeof err?.status === 'number' ? err.status : 1;
  if (status === 1) {
    console.log('[ignore-build] рантайм изменился относительно ' + BASE + ' — собираем');
  } else {
    console.log('[ignore-build] git не дал ответа (' + String(err?.message ?? err) + ') — собираем');
  }
  process.exit(1);
}

console.log('[ignore-build] изменились только docs/ и types/ — сборку отменяем');
process.exit(0);