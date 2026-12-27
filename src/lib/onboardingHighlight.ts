// lib/onboardingHighlight.ts (src/lib/onboardingHighlight.ts)
// Одноразовая подсветка центральной кнопки «Создать задачу» после создания доски.

export const CREATE_TASK_HIGHLIGHT_KEY = 'onitask:onboarding:create-task-highlight';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function resolveStorage(store?: StorageLike | null): StorageLike | null {
  if (store !== undefined) return store;
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function markCreateTaskHighlight(workspaceId: string, store?: StorageLike | null): void {
  if (!workspaceId) return;
  const target = resolveStorage(store);
  if (!target) return;
  try {
    target.setItem(CREATE_TASK_HIGHLIGHT_KEY, workspaceId);
  } catch {
    /* storage might be unavailable */
  }
}

export function readCreateTaskHighlight(store?: StorageLike | null): string | null {
  const target = resolveStorage(store);
  if (!target) return null;
  try {
    return target.getItem(CREATE_TASK_HIGHLIGHT_KEY);
  } catch {
    return null;
  }
}

export function clearCreateTaskHighlight(store?: StorageLike | null): void {
  const target = resolveStorage(store);
  if (!target) return;
  try {
    target.removeItem(CREATE_TASK_HIGHLIGHT_KEY);
  } catch {
    /* ignore */
  }
}
