/**
 * Намерение открыть задачу, переданное между маршрутами через модуль.
 *
 * ЗАЧЕМ. Переход из поиска/очереди «Стола» (/boards) в задачу раньше шёл
 * через URL /flowboard?open_task_id=...: router.replace с query-параметром,
 * затем FlowBoardPage открывал задачу и вторым проходом чистил адрес. В
 * Telegram WebView этот путь давал сбой/чёрный экран после клика по
 * результату. Теперь намерение передаётся этим стором (как SearchActiveContext):
 * openTask awaits переключение доски, кладёт intent и делает обычный переход
 * на /flowboard без query; FlowBoardPage забирает intent после загрузки задач.
 */

import type { TaskLaunchTab } from './taskLaunch';

export interface TaskOpenIntent {
  taskId: string;
  tab?: TaskLaunchTab;
}

let pending: TaskOpenIntent | null = null;
const listeners = new Set<() => void>();
// Задачи из launch_context (deep link Telegram) открываем один раз на документ:
// иначе при каждом возврате на Flow Board старый deep link открывался снова.
const consumedLaunchTasks = new Set<string>();
// Рабочая доска из deep link (kind="flow") применяется один раз на документ:
// иначе после перехода из поиска «Стола» на другую доску эффект снова
// переключал бы обратно на доску из запуска.
let launchWorkspaceConsumed = false;

export function isLaunchWorkspaceConsumed(): boolean {
  return launchWorkspaceConsumed;
}

export function markLaunchWorkspaceConsumed(): void {
  launchWorkspaceConsumed = true;
}

export function isLaunchTaskConsumed(taskId: string): boolean {
  return consumedLaunchTasks.has(taskId);
}

export function markLaunchTaskConsumed(taskId: string | null | undefined): void {
  if (taskId) consumedLaunchTasks.add(taskId);
}

/** Запросить открытие задачи на Flow Board (перед переходом или на месте). */
export function requestTaskOpen(intent: TaskOpenIntent): void {
  pending = intent;
  for (const listener of [...listeners]) listener();
}

/** Забрать отложенное намерение (одноразово). */
export function consumeTaskOpenIntent(): TaskOpenIntent | null {
  const intent = pending;
  pending = null;
  return intent;
}

/** Подписка для уже смонтированного Flow Board (переход без смены маршрута). */
export function subscribeTaskOpenIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Сброс (только для тестов). */
export function clearTaskOpenIntent(): void {
  pending = null;
  consumedLaunchTasks.clear();
  launchWorkspaceConsumed = false;
}
