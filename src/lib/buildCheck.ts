/**
 * Решение «перезагружать ли страницу из-за разошедшейся сборки».
 *
 * После деплоя Vercel удаляет чанги прежнего бандла, а открытая вкладка
 * продолжает запрашивать именно их (404 → «Failed to fetch dynamically
 * imported module» → «Application error»). Клиент узнаёт, что сервер отдаёт
 * другую сборку, и перезагружается.
 *
 * Правило живёт отдельно от React, чтобы его можно было проверить
 * исполнением, а не чтением исходника.
 */

/** Сборка клиента неизвестна или совпадает с серверной — перезагрузка не нужна. */
export function shouldReloadForBuild(args: {
  clientBuild: string | null | undefined;
  serverBuild: string | null | undefined;
  /** Сборка, на которую уже перезагружались в этой сессии. */
  alreadyReloadedFor?: string | null;
}): boolean {
  const client = args.clientBuild ?? '';
  const server = args.serverBuild ?? '';
  if (!client || !server) return false;
  if (client === server) return false;
  // Повторная перезагрузка на ту же сборку = петля. Мягко обновляемся один раз.
  if (args.alreadyReloadedFor && args.alreadyReloadedFor === server) return false;
  return true;
}
