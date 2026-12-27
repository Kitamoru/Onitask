import { describe, expect, it } from 'vitest';
import {
  isBoardCreationPath,
  shouldShowBottomMenu,
} from '@/lib/bottomMenuVisibility';

const base = {
  workspacesCount: 1,
  pathname: '/flowboard',
  searchActive: false,
  searchFocused: false,
  keyboardOpen: false,
  formInputFocused: false,
};

describe('bottomMenuVisibility', () => {
  it('новому пользователю без досок меню не показывается ни на одном экране', () => {
    for (const pathname of ['/', '/flowboard', '/boards', '/settings', '/calendar', '/board/create']) {
      expect(shouldShowBottomMenu({ ...base, workspacesCount: 0, pathname })).toBe(false);
    }
    expect(
      shouldShowBottomMenu({
        ...base,
        workspacesCount: 0,
        pathname: '/board/create',
        formInputFocused: true,
        keyboardOpen: true,
      }),
    ).toBe(false);
  });

  it('у пользователя с досками на создании доски меню есть, но скрывается при клавиатуре', () => {
    expect(isBoardCreationPath('/board/create')).toBe(true);
    expect(isBoardCreationPath('/board/create/manual')).toBe(true);
    expect(isBoardCreationPath('/board/create/')).toBe(true);
    expect(isBoardCreationPath('/flowboard')).toBe(false);

    expect(shouldShowBottomMenu({ ...base, pathname: '/board/create' })).toBe(true);
    expect(shouldShowBottomMenu({ ...base, pathname: '/board/create/manual' })).toBe(true);
    expect(
      shouldShowBottomMenu({ ...base, pathname: '/board/create', formInputFocused: true }),
    ).toBe(false);
    expect(
      shouldShowBottomMenu({ ...base, pathname: '/board/create', keyboardOpen: true }),
    ).toBe(false);
  });

  it('на обычных экранах меню видно, но скрывается при клавиатуре и поиске', () => {
    expect(shouldShowBottomMenu(base)).toBe(true);
    expect(shouldShowBottomMenu({ ...base, keyboardOpen: true })).toBe(false);
    expect(shouldShowBottomMenu({ ...base, searchActive: true })).toBe(false);
    expect(shouldShowBottomMenu({ ...base, searchFocused: true })).toBe(false);
  });
});
