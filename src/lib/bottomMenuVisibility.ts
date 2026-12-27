// lib/bottomMenuVisibility.ts (src/lib/bottomMenuVisibility.ts)
// Единое правило видимости нижнего меню: у нового пользователя без досок его
// нет вообще; на экране создания доски оно есть у пользователя с досками,
// но скрывается, пока открыта клавиатура (фокус в поле) или идёт поиск.

export interface BottomMenuVisibilityInput {
  workspacesCount: number;
  pathname: string | null | undefined;
  searchActive: boolean;
  searchFocused: boolean;
  keyboardOpen: boolean;
  /** Фокус в поле ввода на экране создания доски (открыта клавиатура). */
  formInputFocused?: boolean;
}

export function isBoardCreationPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === '/board/create' || pathname.startsWith('/board/create/');
}

export function shouldShowBottomMenu(input: BottomMenuVisibilityInput): boolean {
  if (input.workspacesCount <= 0) return false;
  if (input.searchActive || input.searchFocused || input.keyboardOpen) return false;
  if (isBoardCreationPath(input.pathname) && input.formInputFocused) return false;
  return true;
}
