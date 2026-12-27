'use client';

/**
 * AiTaskCreator — Global task creation entry point.
 *
 * Renders the BottomMenu with a center button that opens the F-04 AI task
 * creation overlay (TaskCreatorSheet) on every page.
 *
 * Flow (two-phase creation — задача рождается только по подтверждению):
 *   Center button → TaskCreatorSheet (text/voice input + waveform) →
 *   /api/ai/parse-task (только распознавание, БЕЗ записей в БД) →
 *   TaskPreviewSheet (review/edit parsed draft) →
 *   [Confirm] /api/ai/create-task { parsed } (INSERT tasks + enrichment_queue/
 *   task_enrichments + task_events) → refresh FlowBoard data.
 *   [Cancel] — просто закрытие: в БД ничего не было, DELETE не нужен.
 *
 * Active workspace is passed from DataContext as default workspace_id.
 *
 * Based on: onitask_ai_.md §3.1–§3.7, TASKS.md Stage 5 F-04
 * INV-05: All AI-outputs contain workspace_id
 */

import React, { useState, useCallback, useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { BottomMenu } from './BottomMenu';
import { TaskCreatorSheet } from '@/components/ai/TaskCreatorSheet';
import { useQueryClient } from '@tanstack/react-query';
import { BOARD_COUNTS_QUERY_KEY } from '@/lib/api/boardCounts';
import { useTelegramAuth } from '@/hooks/useTelegramAuth';
import { useTelegramViewport } from '@/hooks/useTelegramViewport';
import { KEYBOARD_MIN_DELTA_PX } from '@/lib/sheetViewport';
import { useData } from '@/contexts/DataContext';
import {
  useResetSearchOnRouteChange,
  useSearchActive,
} from '@/components/shared/SearchActiveContext';
import {
  clearCreateTaskHighlight,
  readCreateTaskHighlight,
} from '@/lib/onboardingHighlight';
import {
  isBoardCreationPath,
  shouldShowBottomMenu,
} from '@/lib/bottomMenuVisibility';

export function AiTaskCreator() {
  const { initData } = useTelegramAuth();
  const { viewportHeight, viewportStableHeight } = useTelegramViewport();
  const { loadBoardsData, state } = useData();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [highlightCreate, setHighlightCreate] = useState(false);
  const [formInputFocused, setFormInputFocused] = useState(false);
  const pathname = usePathname();
  const { searchActive, searchFocused } = useSearchActive();
  useResetSearchOnRouteChange();

  // Одноразовая подсказка после создания доски: подсвечиваем кнопку
  // «Создать задачу», пока пользователь не нажмёт её или не истечёт 12 секунд.
  useEffect(() => {
    const wsId = state.activeWorkspaceId;
    const onBoard = pathname === '/flowboard' || pathname === '/';
    if (!onBoard || !wsId) {
      setHighlightCreate(false);
      return;
    }
    setHighlightCreate(readCreateTaskHighlight() === wsId);
  }, [pathname, state.activeWorkspaceId]);

  useEffect(() => {
    if (!highlightCreate) return;
    const timer = setTimeout(() => {
      clearCreateTaskHighlight();
      setHighlightCreate(false);
    }, 12_000);
    return () => clearTimeout(timer);
  }, [highlightCreate]);

  // Клавиатура открыта — Telegram сжал видимую область. Порог отсекает
  // случаи, когда вьюпорт уменьшился не из-за клавиатуры (свернутая
  // шапка Telegram и т.п.).
  const keyboardOpen =
    viewportHeight > 0 &&
    viewportStableHeight > 0 &&
    viewportStableHeight - viewportHeight > KEYBOARD_MIN_DELTA_PX;

  const handleCenterClick = useCallback(() => {
    clearCreateTaskHighlight();
    setHighlightCreate(false);
    setOpen(true);
  }, []);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, []);

  const handleTaskCreated = useCallback(
    async () => {
      clearCreateTaskHighlight();
      setHighlightCreate(false);
      try {
        await loadBoardsData(state.activeWorkspaceId ?? undefined, {
          partial: true,
        });
        // BOARD-AGG: новая задача меняет счётчик «В очереди» на «Столе»
        void queryClient.invalidateQueries({
          queryKey: BOARD_COUNTS_QUERY_KEY,
        });
      } catch (err) {
        console.error(
          '[AiTaskCreator] Failed to refresh after task creation:',
          err,
        );
      }
    },
    [loadBoardsData, state.activeWorkspaceId, queryClient],
  );

  // На экране создания доски меню скрывается, как только пользователь
  // открывает клавиатуру. Ориентируемся на фокус в поле ввода: это работает
  // и там, где Telegram не присылает сжатый viewport (iOS/десктоп), в отличие
  // от разницы viewportStableHeight - viewportHeight.
  useEffect(() => {
    if (!isBoardCreationPath(pathname)) {
      setFormInputFocused(false);
      return;
    }
    const isEditable = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      if (target.tagName === 'TEXTAREA') return true;
      if (target.tagName === 'INPUT') {
        const type = (target as HTMLInputElement).type;
        return ![
          'button',
          'submit',
          'reset',
          'checkbox',
          'radio',
          'file',
          'range',
          'color',
          'image',
        ].includes(type);
      }
      return false;
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (isEditable(event.target)) setFormInputFocused(true);
    };
    const handleFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (!next || !isEditable(next)) setFormInputFocused(false);
    };
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, [pathname]);

  // У нового пользователя без досок меню нет вообще до создания первой
  // доски. У пользователя с досками на экране создания доски оно есть и
  // прячется при открытой клавиатуре/поиске.
  const showBottomMenu = shouldShowBottomMenu({
    workspacesCount: state.workspaces.items.length,
    pathname,
    searchActive,
    searchFocused,
    keyboardOpen,
    formInputFocused,
  });

  return (
    <>
      {showBottomMenu && (
        <BottomMenu
          onCenterClick={handleCenterClick}
          highlightCreate={highlightCreate}
        />
      )}

      {/* AI task creation bottom sheet */}
      <TaskCreatorSheet
        initData={initData}
        open={open}
        onClose={handleClose}
        onTaskCreated={handleTaskCreated}
        workspaceId={state.activeWorkspaceId}
      />
    </>
  );
}
