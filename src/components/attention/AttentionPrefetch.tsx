'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getAttentionQueue } from '@/lib/api/attention';
import {
  ATTENTION_COUNTERS_STALE_MS,
  attentionCountersQueryKey,
  invalidateAttentionQueries,
} from '@/lib/api/attentionQuery';
import { getClient } from '@/lib/supabase/client';

/**
 * Префетч очереди «Требует внимания» при загрузке приложения.
 *
 * Виджет читает ровно тот же ключ кэша, поэтому к моменту его отрисовки данные
 * уже в кэше: счётчик не мигает «…» и не прыгает числом после загрузки экрана.
 *
 * Ждём initData: Telegram SDK грузится afterInteractive, и запрос без него
 * вернул бы 401. Неудачный запрос убираем из кэша, чтобы виджет не увидел
 * ошибку вместо данных.
 */
export function AttentionPrefetch({
  scope,
  workspaceId,
}: {
  scope: 'workspace' | 'all';
  /** Обязателен при scope='workspace'. */
  workspaceId?: string;
}) {
  const queryClient = useQueryClient();
  const [authReady, setAuthReady] = useState(false);
  const enabled = scope === 'all' || Boolean(workspaceId);

  useEffect(() => {
    const telegram = (
      window as unknown as {
        Telegram?: { WebApp?: { initData?: string } };
      }
    )?.Telegram?.WebApp;
    const hasInitData = () => Boolean(telegram?.initData);
    if (hasInitData()) {
      setAuthReady(true);
      return;
    }
    const timer = setInterval(() => {
      if (!hasInitData()) return;
      clearInterval(timer);
      setAuthReady(true);
    }, 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!authReady || !enabled) return;
    const queryKey = attentionCountersQueryKey(scope, workspaceId);
    void (async () => {
      try {
        await queryClient.fetchQuery({
          queryKey,
          queryFn: () => getAttentionQueue({ scope, workspaceId, filter: 'all', limit: 1 }),
          staleTime: ATTENTION_COUNTERS_STALE_MS,
        });
      } catch {
        // Ошибка (401 без сессии, 500) не должна остаться в кэше: виджет
        // перезапросит очередь сам.
        queryClient.removeQueries({ queryKey });
      }
    })();
  }, [queryClient, scope, workspaceId, enabled, authReady]);

  // Серверные действия (review из карточки/Telegram, эскалации, checkpoint,
  // submit и т.п.) шлют task_changed в канал flowboard-metrics. Инвалидируем
  // очередь/счётчики, чтобы они не ждали ручного обновления страницы.
  useEffect(() => {
    if (!enabled) return;
    const supabase = getClient();
    const channel = supabase
      .channel('flowboard-metrics')
      .on(
        'broadcast',
        { event: 'task_changed' },
        ({ payload }: { payload: { workspace_id?: string } }) => {
          if (
            scope === 'workspace' &&
            payload?.workspace_id &&
            workspaceId &&
            payload.workspace_id !== workspaceId
          ) {
            return;
          }
          invalidateAttentionQueries(queryClient);
        },
      )
      .subscribe();
    return () => {
      try {
        supabase.removeChannel(channel);
      } catch {
        // Канал мог быть уже удалён при размонтировании.
      }
    };
  }, [queryClient, scope, workspaceId, enabled]);

  return null;
}
