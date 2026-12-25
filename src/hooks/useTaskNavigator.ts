import { useCallback } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useData } from '@/contexts/DataContext';
import { withTelegramHash } from '@/lib/keepHash';
import { requestTaskOpen } from '@/lib/taskOpenIntent';
import type { TaskLaunchTab } from '@/lib/taskLaunch';

export interface OpenTaskOptions {
  taskId: string;
  workspaceId: string;
  tab?: TaskLaunchTab;
  source?: string;
}

/** One task-opening path for queue cards, bot actions and future deep links. */
export function useTaskNavigator() {
  const router = useRouter();
  const pathname = usePathname();
  const { state, setActiveWorkspace, loadBoardsData } = useData();

  const openTask = useCallback(async ({
    taskId,
    workspaceId,
    tab = 'general',
    source = 'app',
  }: OpenTaskOptions) => {
    if (state.activeWorkspaceId !== workspaceId) {
      await setActiveWorkspace(workspaceId);
    } else if (!state.tasks.items.some((task) => task.id === taskId)) {
      await loadBoardsData(workspaceId, { partial: true });
    }

    // Намерение открыть задачу передаём через модульный intent, а не через
    // query-параметр: переход из поиска «Стола» больше не зависит от
    // open_task_id в адресе и очистки URL в Telegram WebView.
    void source;
    requestTaskOpen({ taskId, tab });
    const onFlowBoard = pathname === '/flowboard' || pathname === '/';
    if (!onFlowBoard) {
      router.replace(withTelegramHash('/flowboard'), { scroll: false });
    }
  }, [loadBoardsData, pathname, router, setActiveWorkspace, state.activeWorkspaceId, state.tasks.items]);

  return { openTask };
}
