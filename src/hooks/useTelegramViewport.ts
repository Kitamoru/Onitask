'use client';

import { useSyncExternalStore } from 'react';
import {
  getTelegramViewportSnapshot,
  subscribeTelegramViewport,
  type TelegramViewportSnapshot,
} from '@/lib/telegramViewport';

/**
 * Геометрия вьюпорта Telegram без подписки на auth-контекст.
 * Перерисовывает только потребителя (AiTaskCreator) и только когда heights
 * реально изменились на стабильном кадре.
 */
export function useTelegramViewport(): TelegramViewportSnapshot {
  return useSyncExternalStore(
    subscribeTelegramViewport,
    getTelegramViewportSnapshot,
    getTelegramViewportSnapshot,
  );
}
