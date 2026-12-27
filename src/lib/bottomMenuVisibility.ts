// lib/bottomMenuVisibility.ts (src/lib/bottomMenuVisibility.ts)
// Единое правило видимости нижнего меню: оно не показывается новому
// пользователю без досок, на экранах создания доски и пока открыта
// клавиатура/поиск.

export interface BottomMenuVisibilityInput {
  workspacesCount: number;
  pathname: string | null | undefined;
  searchActive: boolean;
  searchFocused: boolean;
  keyboardOpen: boolean;
}

export function isBoardCreationPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === '/board/create' || pathname.startsWith('/board/create/');
}

export function shouldShowBottomMenu(input: BottomMenuVisibilityInput): boolean {
  if (input.workspacesCount <= 0) return false;
  if (isBoardCreationPath(input.pathname)) return false;
  if (input.searchActive || input.searchFocused || input.keyboardOpen) return false;
  return true;
}
