import type { InitResponse } from '../../types/api';

/**
 * launchTarget — разбор deep link, который Telegram присылает в start_param.
 *
 * Путь: start_param -> /api/init -> InitResponse.launch_context.
 * Раньше этот разбор жил в корневом экране (/), который потом уходил на
 * /flowboard клиентским переходом. С волной В5 корневой экран — это доска,
 * поэтому разбор живёт здесь и применяется на самой доске.
 *
 * Модуль чистый: без React и без побочных эффектов — его можно проверить
 * тестами без подделки окружения.
 */

export type LaunchContext = InitResponse['launch_context'];

/** Параметры доски, которые надо применить при входе по launch_context. */
export interface BoardLaunchParams {
  /** id задачи (для kind="task" — id родителя, если это подзадача). */
  open_task_id?: string;
  /** Подзадача, которую надо раскрыть внутри карточки родителя. */
  subtask_id?: string;
  /** Вкладка карточки задачи. */
  tab?: string;
  /** id доски, на которую надо переключиться (kind="flow"). */
  workspace_id?: string;
}

/**
 * Параметры доски из launch_context.
 *
 * Для kind="task" доска уже выбрана сервером (/api/init отдаёт её в
 * last_active_workspace_id), поэтому workspace_id здесь не возвращается —
 * это совпадает с прежним поведением корневого экрана.
 */
export function launchBoardParams(launch: LaunchContext | null | undefined): BoardLaunchParams {
  if (!launch) return {};
  if (launch.kind === 'task') {
    return {
      open_task_id: launch.task_id,
      ...(launch.subtask_id ? { subtask_id: launch.subtask_id } : {}),
      ...(launch.tab ? { tab: launch.tab } : {}),
    };
  }
  if (launch.kind === 'flow') {
    return { workspace_id: launch.workspace_id };
  }
  return {};
}

/**
 * Маршрут, на который надо уйти, если deep link ведёт не на доску:
 * событие календаря или сам календарь. Для доски возвращается null.
 */
export function launchRoute(launch: LaunchContext | null | undefined): string | null {
  if (!launch) return null;
  if (launch.kind === 'event') {
    return '/calendar?event_id=' + encodeURIComponent(launch.event_id);
  }
  if (launch.kind === 'calendar') return '/calendar';
  return null;
}
