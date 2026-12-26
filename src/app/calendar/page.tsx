'use client';

import React, { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { CalendarTabs } from '@/components/calendar/CalendarTabs';
import { DayView } from '@/components/calendar/DayView';
import { MonthView } from '@/components/calendar/MonthView';
import { WeekStrip } from '@/components/calendar/WeekStrip';
import { EventDetailSheet } from '@/components/calendar/EventDetailSheet';
import { CalendarConnectionSheet } from '@/components/calendar/CalendarConnectionSheet';
import { getCalendarEvents, getCalendarConnections, syncCalendar, setEventRecurrence } from '@/lib/api/calendar';
import { recurrenceRuleForOption, type RecurrenceOption } from '@core/calendarRecurrence';
import { useTelegramAuth } from '@/hooks/useTelegramAuth';
import { useData } from '@/contexts/DataContext';
import { groupEventsByDate, calendarAccountColor } from '@/lib/calendar';
import type {
  CalendarEvent,
  CalendarConnection,
  CalendarProvider,
  CalendarViewMode,
} from '@/types/calendar';
import { OrbitLoader } from '@/components/shared/OrbitLoader';
import {
  IconBuildingSkyscraper,
  IconCalendarOff,
  IconCalendarWeek,
  IconKey,
  IconPlus,
} from '@tabler/icons-react';

type SyncStatus = 'idle' | 'syncing' | 'success' | 'error';

/**
 * How stale calendar data may get before an automatic sync runs on open.
 *
 * A sync is a write against Yandex, not a cheap read: one run walks the
 * CalDAV home-set and GETs every event .ics (measured ~2.7 s and 18 requests
 * for an 18-event calendar). So unlike board counts there is no
 * `refetchInterval` here — that would hammer CalDAV all day. Instead we sync
 * once when the calendar is opened, and only if the data is older than this.
 */
const AUTO_SYNC_STALE_MS = 15 * 60_000;

function CalendarContent() {
  const { isLoading: authLoading, data: authData, initData } = useTelegramAuth();
  const { state, loadBoardsData } = useData();
  // Deep link `event_<uuid>` из Telegram: событие надо открыть сразу.
  const searchParams = useSearchParams();
  const openEventId = searchParams.get('event_id');
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [connections, setConnections] = useState<CalendarConnection[]>([]);
  // Distinguishes "loaded and there is none" from "not loaded yet / failed" —
  // without it a failed load renders the "not connected" empty state.
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [selectedDate, setSelectedDate] = useState<Date>(new Date());
  // Day/Month are two ends of one scale, so the day is the default landing.
  const [viewMode, setViewMode] = useState<CalendarViewMode>('day');
  const [viewMonth, setViewMonth] = useState<Date>(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null);
  // Which account the action sheet is open for.
  const [activeConnection, setActiveConnection] = useState<CalendarConnection | null>(null);
  const [error, setError] = useState<string | null>(null);

  // OAuth code modal state
  const [showTokenModal, setShowTokenModal] = useState(false);
  const [oauthToken, setOauthToken] = useState('');
  const [tokenSubmitting, setTokenSubmitting] = useState(false);
  const [oauthInstructions, setOauthInstructions] = useState('');
  // Полная ссылка авторизации Яндекса (oauth.yandex.ru/authorize?client_id=…),
  // которую вернул /api/calendar/connect. Нужна, потому что автоматическое
  // открытие окна в Telegram WebView срабатывает не у всех клиентов: у части
  // людей страница Яндекса так и не открывалась, а в модалке их ждала ссылка
  // на «страницу с кодом» без параметров — мёртвая страница, кода там нет.
  const [oauthUrl, setOauthUrl] = useState('');

  // CalDAV app password modal state (CAL-08). Yandex CalDAV rejects the OAuth
  // token, so a password is required before any event can be synced.
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [caldavPassword, setCaldavPassword] = useState('');
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);

  // Use active workspace from DataContext (like flowboard does)
  const workspaceId = state.activeWorkspaceId;

  // Ref to prevent duplicate loadData calls when deps change rapidly
  const loadingRef = useRef(false);
  const loadedProfileRef = useRef<string | null>(null);
  // Auto-sync fires at most once per open; the manual button is unaffected.
  const autoSyncRef = useRef(false);
  // Deep link: событие открывается один раз, иначе возврат на экран
  // переоткрывал бы шторку поверх того, что юзер уже закрыл.
  const openedDeepLinkEventRef = useRef<string | null>(null);

  useEffect(() => {
    if (!authLoading && !workspaceId) {
      loadBoardsData(undefined).catch(() => {});
    }
  }, [authLoading, workspaceId, loadBoardsData]);

  useEffect(() => {
    // Skip if already loading or already loaded for this profile
    if (loadingRef.current || !workspaceId || authLoading) return;
    // `initData` is separate state in useTelegramAuth and is filled only after
    // the Telegram SDK loads, so profile_id can be ready before it. Loading
    // without it gets a 401, and the "already loaded" latch below would then
    // block every retry for the rest of the session — the calendar stayed
    // "not connected" on every open.
    if (!initData) return;
    if (!authData?.profile_id) {
      if (!authLoading && !workspaceId) {
        setIsLoading(false);
      }
      return;
    }

    // Only load once per profile_id
    if (loadedProfileRef.current === authData.profile_id) return;

    loadingRef.current = true;
    loadData()
      .then((loaded) => {
        // Latch only on success, otherwise a transient failure is permanent.
        if (loaded) loadedProfileRef.current = authData.profile_id;
      })
      .finally(() => {
        loadingRef.current = false;
      });
  }, [workspaceId, authLoading, initData, authData?.profile_id]);

  // Auto-sync on open. Syncs once, and only when the stored data has gone
  // stale — AUTO_SYNC_STALE_MS is the throttle, since each run is a write
  // against Yandex. Runs silently: the data already on screen stays visible
  // and a failure does not raise an error banner, because nothing the user
  // was looking at became wrong. The manual button is there for a retry.
  useEffect(() => {
    if (autoSyncRef.current) return;
    if (!connectionsLoaded || isLoading) return;

    // Every active account is synced, not just the first: with two connected
    // accounts the second would otherwise never be refreshed, and since
    // migration 129 it is the sync that fills in each event's connection_id.
    const stale = connections.filter((c) => {
      if (!c.is_active || !c.has_caldav_password) return false;
      const last = c.last_sync_at ? Date.parse(c.last_sync_at) : NaN;
      const age = Date.now() - last;
      // Never synced (null) counts as stale.
      return !Number.isFinite(age) || age > AUTO_SYNC_STALE_MS;
    });
    if (stale.length === 0) return;

    autoSyncRef.current = true;
    for (const connection of stale) {
      void handleSync(connection, { silent: true });
    }
  }, [connections, connectionsLoaded, isLoading]);

  /**
   * Открывает событие из deep link, когда данные уже загружены.
   * Ждём загрузки: иначе события ещё нет в списке и подсветить нечего.
   */
  useEffect(() => {
    if (!openEventId || openedDeepLinkEventRef.current === openEventId) return;
    const match = events.find((e) => e.id === openEventId);
    if (!match) return;
    openedDeepLinkEventRef.current = openEventId;
    setSelectedDate(new Date(match.start_at));
    setSelectedEvent(match);
  }, [events, openEventId]);

  /**
   * Loads connections + events.
   *
   * `silent` leaves the screen as it is — no full-page loader, no error reset.
   * Used by the background auto-sync, where the events on screen are still
   * valid, just slightly old, and replacing them with a spinner would be a
   * worse experience than the staleness.
   */
  async function loadData(silent = false): Promise<boolean> {
    if (!workspaceId) return false;

    if (!silent) {
      setIsLoading(true);
      setError(null);
    }

    try {
      const [eventsRes, connectionsRes] = await Promise.all([
        getCalendarEvents(authData?.profile_id ?? '', {
          initData,
          startDate: new Date(new Date().getFullYear(), 0, 1),
          endDate: new Date(new Date().getFullYear(), 11, 31),
        }),
        getCalendarConnections(authData?.profile_id ?? '', initData),
      ]);

      if (connectionsRes.error) {
        console.error('Failed to load calendar connections:', connectionsRes.error);
        // Surface the failure instead of falling through to the empty state,
        // which would claim the calendar is not connected.
        setError('Не удалось загрузить подключения календаря');
        return false;
      }
      setConnections(connectionsRes.data ?? []);
      setConnectionsLoaded(true);

      if (eventsRes.error && (connectionsRes.data?.length ?? 0) > 0) {
        console.error('Failed to load calendar events:', eventsRes.error);
        setError('Не удалось загрузить события календаря');
      } else {
        setEvents(eventsRes.data ?? []);
      }
      return true;
    } catch (err) {
      console.error('Calendar page error:', err);
      setError('Произошла ошибка при загрузке данных');
      return false;
    } finally {
      if (!silent) setIsLoading(false);
    }
  }

  async function handleConnect(provider: CalendarProvider) {
    try {
      if (!initData) {
        throw new Error('Нет данных авторизации Telegram');
      }

      const response = await fetch(`/api/calendar/connect/${provider}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ init_data: initData }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to get OAuth URL');
      }

      const data = await response.json();
      if (data.success && data.url) {
        setOauthUrl(data.url);
        // Open OAuth authorization in new window
        window.open(data.url, '_blank', 'noopener,noreferrer');
        // Show code input modal with instructions
        setOauthInstructions(data.instructions || 'Разрешите доступ на странице Яндекса, скопируйте код авторизации и вставьте его ниже.');
        setShowTokenModal(true);
        setOauthToken('');
      }
    } catch (err) {
      console.error(`Connect failed for ${provider}:`, err);
      setError(`Ошибка подключения: ${err instanceof Error ? err.message : 'unknown'}`);
    }
  }

  async function handleStoreToken() {
    if (!oauthToken?.trim()) {
      setError('Код авторизации не введен');
      return;
    }

    if (!initData) {
      setError('Нет данных авторизации Telegram');
      return;
    }

    setTokenSubmitting(true);
    try {
      // Yandex redirect_uri is fixed to oauth.yandex.ru/verification_code, so
      // the user pastes the authorization code here instead of us receiving it.
      // profile_id is resolved server-side from init_data.
      const response = await fetch('/api/calendar/verify-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'yandex',
          code: oauthToken.trim(),
          init_data: initData,
        }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.success) {
        throw new Error(result.error || 'Не удалось подключить календарь');
      }

      // Success — close modal and reload data
      setShowTokenModal(false);
      setOauthToken('');
      await loadData();
      setSyncStatus('success');
      setTimeout(() => setSyncStatus('idle'), 2000);
    } catch (err) {
      console.error('[Calendar] Authorization code exchange error:', err);
      const errMsg = err instanceof Error ? err.message : 'unknown';
      setError(`Ошибка подключения: ${errMsg}`);
    } finally {
      setTokenSubmitting(false);
    }
  }

  /**
   * Saves the CalDAV app password and immediately attempts a sync, so the user
   * sees whether the password actually works instead of a silent no-op.
   */
  async function handleSavePassword(connection: CalendarConnection | null) {
    if (!connection) {
      setPasswordError('Уётная запись календаря не найдена');
      return;
    }
    const password = caldavPassword.trim();
    if (!password) {
      setPasswordError('Введите пароль приложения');
      return;
    }
    if (!initData) {
      setPasswordError('Нет данных авторизации Telegram');
      return;
    }

    setPasswordSubmitting(true);
    setPasswordError(null);

    try {
      const { setCalDavPassword } = await import('@/lib/api/calendar');
      const result = await setCalDavPassword(password, connection.id, initData);

      if (!result.success) {
        setPasswordError(
          result.error === 'missing_caldav_password'
            ? 'Введите пароль приложения'
            : 'Не удалось сохранить пароль'
        );
        return;
      }

      setShowPasswordModal(false);
      setCaldavPassword('');
      setShowPassword(false);
      await loadData();

      // Try a sync right away: a wrong password only shows up here.
      if (authData?.profile_id) {
        setIsSyncing(true);
        setSyncStatus('syncing');
        try {
          const syncResult = await syncCalendar(
            {
              profile_id: authData.profile_id,
              provider: connection.provider,
              action: 'sync',
              connection_id: connection.id,
            },
            initData
          );
          const { errors } = (syncResult ?? {}) as { errors?: string[] };

          // Only an actual error means the password was refused. The Edge
          // Function answers 200 with an `errors` array when CalDAV failed, so
          // an empty array plus zero events means the password was accepted and
          // the account simply has nothing in the window -- which is not a
          // password problem and must not be reported as one.
          if (errors && errors.length > 0) {
            setPasswordError(
              errors[0] === 'caldav_auth_failed_401'
                ? 'Пароль сохранён, но Яндекс его не принял. Проверьте, что создан пароль типа «Календарь».'
                : `Пароль сохранён, но синхронизация не удалась: ${errors[0]}`,
            );
            setShowPasswordModal(true);
            return;
          }

          setSyncStatus('success');
          setTimeout(() => setSyncStatus('idle'), 2000);
          await loadData();
        } catch {
          setPasswordError('Пароль сохранён, но синхронизация не удалась');
          setShowPasswordModal(true);
        } finally {
          setIsSyncing(false);
          setSyncStatus('idle');
        }
      }
    } catch {
      setPasswordError('Что-то пошло не так. Попробуйте ещё раз');
    } finally {
      setPasswordSubmitting(false);
    }
  }

  /**
   * Syncs one account. Addressed by connection id rather than (profile, provider)
   * because several accounts of the same provider can exist.
   */
  async function handleSync(
    connection: CalendarConnection,
    opts: { silent?: boolean } = {}
  ) {
    if (!workspaceId || !authData?.profile_id) return;
    const silent = opts.silent ?? false;
    const provider = connection.provider;
    
    console.log('[Calendar/handleSync] START', {
      provider,
      profile_id: authData.profile_id,
      workspace_id: workspaceId,
    });
    
    setIsSyncing(true);
    setSyncStatus('syncing');

    try {
      const result = await syncCalendar(
        {
          profile_id: authData.profile_id,
          provider,
          action: 'sync',
          connection_id: connection.id,
        },
        initData
      );
      
      console.log('[Calendar/handleSync] Success', result);
      // A background sync keeps the quiet «синхронизация…» chip in the header
      // instead of a celebratory flash nobody asked for.
      if (!silent) {
        setSyncStatus('success');
        setTimeout(() => setSyncStatus('idle'), 2000);
      }
      await loadData(silent);
    } catch (err) {
      console.error('[Calendar/handleSync] Error:', err);
      // A failed background refresh must not interrupt the user with an error
      // banner — nothing they were looking at became wrong.
      if (!silent) {
        const errMsg = err instanceof Error ? err.message : String(err);
        setError(`Синхронизация не удалась: ${errMsg}`);
        setSyncStatus('error');
      }
    } finally {
      setIsSyncing(false);
      // The non-silent path already moved off 'syncing' above (success flash or
      // the error state). The silent one has to clear it here, or the header
      // chip would claim «синхронизация…» forever after a background run.
      if (silent) setSyncStatus('idle');
    }
  }

  /**
   * Removes one account.
   *
   * The Edge Function clears events by (profile, provider), which is exact while
   * one account exists but would take a second account's events with it, so the
   * survivors are re-synced straight after. Their data lives in Yandex, so
   * nothing is lost — only re-fetched.
   */
  async function handleDeleteConnection(connection: CalendarConnection) {
    const profileId = authData?.profile_id;
    if (!profileId) throw new Error('Нет данных авторизации');

    const { disconnectCalendar } = await import('@/lib/api/calendar');
    const result = await disconnectCalendar(
      connection.id,
      profileId,
      connection.provider,
      initData,
    );
    if (!result.success) {
      throw new Error(result.error ?? 'Не удалось удалить интеграцию');
    }

    setActiveConnection(null);
    await loadData();

    for (const other of connections) {
      if (other.id === connection.id) continue;
      await handleSync(other, { silent: true });
    }
  }

  async function handleRecurrenceUpdate(event: CalendarEvent, option: RecurrenceOption) {
    const result = await setEventRecurrence(event.id, option, initData);
    if (!result.success) {
      console.error('Failed to update recurrence:', result.error);
      throw new Error('Не удалось изменить регулярность события');
    }
    await loadData();
    // Смена частоты у вхождения перестраивает всю серию: само вхождение
    // могло быть удалено, поэтому карточку закрываем.
    if (option !== 'none' && event.recurrence_master_id) {
      setSelectedEvent(null);
      return;
    }
    setSelectedEvent((prev) => {
      if (!prev || prev.id !== event.id) return prev;
      if (option === 'none') {
        return { ...prev, recurrence_rule: null, recurrence_master_id: null };
      }
      return { ...prev, recurrence_rule: recurrenceRuleForOption(option) };
    });
  }

  async function handleReminderUpdate(eventId: string, minutes: number | null) {
    try {
      const { updateReminderSettings } = await import('@/lib/api/calendar');
      const result = await updateReminderSettings(eventId, minutes);
      if (!result.success) {
        console.error('Failed to update reminder:', result.error);
      }
      await loadData();
    } catch (err) {
      console.error('Failed to update reminder:', err);
    }
  }

  // The account the password modal acts on: whichever still lacks one.
  const passwordTargetConnection =
    connections.find((c) => c.has_caldav_password === false) ?? null;

  // Event colour follows the account the event was synced from. Rows not yet
  // re-attributed after migration 129 keep the provider colour rather than
  // losing their mark.
  const eventColorFor = React.useMemo(() => {
    const byId = new Map(connections.map((c) => [c.id, c.color_index]));
    return (event: CalendarEvent): string => {
      const index = event.connection_id ? byId.get(event.connection_id) : undefined;
      return index === undefined
        ? 'var(--color-signal-yellow)'
        : calendarAccountColor(index);
    };
  }, [connections]);

  // Per-day presence counts, keyed by local day so the strip dots and the
  // month grid agree with what the day view will show.
  const eventCounts = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const [key, list] of groupEventsByDate(events)) {
      map.set(key, list.length);
    }
    return map;
  }, [events]);

  const bgStyle = { background: 'var(--color-bg-primary-dark, #0A0A0A)' };

  // Loading state while auth or workspace is loading
  if (authLoading || (!workspaceId && !state.tasks.items.length)) {
    return (
      <div className="flex items-center justify-center h-full min-h-dvh" style={bgStyle}>
        <OrbitLoader />
      </div>
    );
  }

  // No workspace selected
  if (!workspaceId) {
    return (
      <div className="flex flex-col items-center justify-center h-full min-h-dvh px-4" style={bgStyle}>
        <IconBuildingSkyscraper
          size={48}
          stroke={1.25}
          className="mb-3 flex-none"
          style={{ color: 'var(--color-text-muted)' }}
          aria-hidden="true"
        />
        <p className="text-heading-sm font-medium mb-2" style={{ color: 'var(--color-text-primary)' }}>
          Рабочая область не выбрана
        </p>
        <p className="text-body-sm" style={{ color: 'var(--color-text-muted)' }}>
          Перейдите на доску задач, чтобы подключить календарь
        </p>
      </div>
    );
  }

  return (
    <div
      className="flex flex-col h-tg-screen overflow-hidden"
      style={{ 
        ...bgStyle,
        paddingTop: 'max(64px, var(--tg-content-safe-top, 0px))',
        paddingBottom: 'calc(var(--size-bottom-menu-height) + 16px)',
      }}
    >
      <header
        className="flex items-center justify-between px-4 pt-0 pb-3 border-b"
        style={{ borderColor: 'var(--color-border-default)' }}
      >
        <div className="flex items-center gap-2">
          <IconCalendarWeek size={20} stroke={1.5} className="flex-none" aria-hidden="true" />
          <h1
            style={{
              fontFamily: 'var(--font-family-display)',
              fontSize: '20px',
              lineHeight: '24px',
              fontWeight: 500,
              letterSpacing: '-0.025em',
              color: 'var(--color-text-primary)',
            }}
          >
            Календарь
          </h1>
        </div>

        <div className="flex items-center gap-2">
          {syncStatus === 'syncing' && (
            <span className="text-body-sm animate-pulse" style={{ color: 'var(--color-accent-amber)' }}>
              Синхронизация...
            </span>
          )}
          {syncStatus === 'success' && (
            <span className="text-body-sm" style={{ color: 'var(--color-signal-green)' }}>
              ✓ Синхронизировано
            </span>
          )}
          {syncStatus === 'error' && (
            <span className="text-body-sm" style={{ color: 'var(--color-error)' }}>
              ✕ Ошибка
            </span>
          )}
        </div>
      </header>

      {/* Connections bar with sync buttons */}
      {connections.length > 0 && (
        <div
          className="flex flex-col gap-2 px-4 py-2 border-b"
          style={{ borderColor: 'var(--color-border-default)', backgroundColor: 'var(--color-bg-dark)' }}
        >
          <div className="flex items-center gap-2 overflow-x-auto">
            {connections.map((conn) => (
              <button
                key={conn.id}
                type="button"
                onClick={() => setActiveConnection(conn)}
                className="flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 shrink-0 transition-colors duration-fast active:scale-95"
                style={{ backgroundColor: 'var(--color-bg-surface)', border: '1px solid var(--color-border-white-subtle)' }}
                aria-label={`${conn.provider_account_email}, действия интеграции`}
              >
                <span
                  className="flex h-2 w-2 rounded-full flex-none"
                  style={{ backgroundColor: calendarAccountColor(conn.color_index) }}
                />
                <span className="text-body-xs whitespace-nowrap" style={{ color: 'var(--color-text-muted)' }}>
                  {conn.provider_account_email}
                </span>
              </button>
            ))}

            <button
              type="button"
              onClick={() => void handleConnect('yandex')}
              className="flex items-center gap-1 rounded-[4px] px-2.5 py-1 shrink-0 transition-colors duration-fast active:scale-95"
              style={{ backgroundColor: 'var(--color-bg-surface)', border: '1px dashed var(--color-border-default)' }}
              aria-label="Добавить календарь"
            >
              <IconPlus size={12} stroke={2} className="flex-none" aria-hidden="true" />
              <span className="text-body-xs whitespace-nowrap" style={{ color: 'var(--color-text-muted)' }}>
                Добавить
              </span>
            </button>
          </div>

          {/* CalDAV app password (CAL-08): without it the OAuth token cannot read
              the calendar, so this is a blocking state, not a nicety. */}
          {connections.some((c) => c.has_caldav_password === false) && (
            <div
              className="flex flex-col gap-2 rounded-md px-3 py-2.5 border"
              style={{ backgroundColor: 'rgba(245, 158, 11, 0.1)', borderColor: 'var(--color-accent-amber)' }}
            >
              <p className="text-body-xs" style={{ color: 'var(--color-text-primary)' }}>
                Чтобы события появились, нужен пароль приложения Яндекс
              </p>
              <button
                onClick={() => {
                  setPasswordError(null);
                  setShowPasswordModal(true);
                }}
                className="
                  self-start rounded-card px-3 py-1.5
                  text-body-xs font-medium
                  transition-all duration-fast
                  hover:opacity-90 active:scale-95
                  focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber
                "
                style={{ backgroundColor: 'var(--color-accent-amber)', color: '#000' }}
              >
                Добавить пароль
              </button>
            </div>
          )}

          {/* Freshness — only shown once a sync has actually succeeded. */}
          {connections.some((c) => c.last_sync_at) && (
            <p className="text-body-xs" style={{ color: 'var(--color-text-muted)' }}>
              Синхронизировано{' '}
              {new Date(
                Math.max(...connections.map((c) => new Date(c.last_sync_at ?? 0).getTime()))
              ).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
            </p>
          )}
        </div>
      )}

      {/* No connections state — show connect button. Only once a load actually
          succeeded, so a failed request is not reported as "not connected". */}
      {connectionsLoaded && connections.length === 0 && !isLoading && (
        <div className="flex flex-col items-center justify-center px-4 py-8 text-center">
          <IconCalendarOff
            size={48}
            stroke={1.25}
            className="mb-3 flex-none"
            style={{ color: 'var(--color-text-muted)' }}
            aria-hidden="true"
          />
          <p className="text-heading-sm font-medium mb-2" style={{ color: 'var(--color-text-primary)' }}>
            Календари не подключены
          </p>
          <p className="text-body-sm mb-4 max-w-xs" style={{ color: 'var(--color-text-muted)' }}>
            Подключите Яндекс Календарь для синхронизации событий
          </p>
          
          {/* Connect Yandex button */}
          <button
            onClick={() => handleConnect('yandex')}
            className="
              rounded-card px-4 py-2
              text-body-sm font-medium
              transition-all duration-fast
              hover:opacity-90 active:scale-95
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber
            "
            style={{
              backgroundColor: 'var(--color-accent-amber)',
              color: '#000',
            }}
            aria-label="Подключить Яндекс Календарь"
          >
            🟡 Подключить Яндекс Календарь
          </button>
        </div>
      )}

      {error && (
        <div
          className="mx-4 mt-4 rounded-md px-3 py-2 border"
          style={{ backgroundColor: 'rgba(239, 68, 68, 0.1)', borderColor: 'var(--color-error)' }}
        >
          <p className="text-body-sm" style={{ color: 'var(--color-error)' }}>
            ⚠ {error}
          </p>
        </div>
      )}

      {(connections.length > 0 || isLoading) && (
        <div className="flex-1 min-h-0 flex flex-col">
          <CalendarTabs activeMode={viewMode} onModeChange={setViewMode} />

          {viewMode === 'day' ? (
            <>
              <WeekStrip
                selectedDate={selectedDate}
                onDateSelect={setSelectedDate}
                eventCounts={eventCounts}
              />
              <div className="flex-1 min-h-0">
                <DayView
                  date={selectedDate}
                  events={events}
                  onEventClick={setSelectedEvent}
                  colorFor={eventColorFor}
                  isLoading={isLoading}
                />
              </div>
            </>
          ) : (
            <div className="flex-1 min-h-0">
              <MonthView
                month={viewMonth}
                onMonthChange={setViewMonth}
                selectedDate={selectedDate}
                onDateSelect={(date) => {
                  setSelectedDate(date);
                  setViewMode('day');
                }}
                events={events}
              />
            </div>
          )}
        </div>
      )}

      <EventDetailSheet
        event={selectedEvent}
        onClose={() => setSelectedEvent(null)}
        onEditReminder={handleReminderUpdate}
        onEditRecurrence={handleRecurrenceUpdate}
      />

      <CalendarConnectionSheet
        connection={activeConnection}
        onClose={() => setActiveConnection(null)}
        onSync={(connection) => {
          setActiveConnection(null);
          void handleSync(connection);
        }}
        onDelete={handleDeleteConnection}
        isSyncing={isSyncing}
        eventCount={events.length}
        hasOtherAccounts={connections.length > 1}
      />

      {/* Authorization code modal */}
      {showTokenModal && (
        <div
          className="
            fixed inset-x-0 z-modal flex items-end justify-center
            sm:items-center
            pb-safe-bottom pt-safe-top
          "
          role="dialog"
          aria-modal="true"
          aria-label="Ввод кода авторизации"
        >
          {/* Backdrop */}
          <div
            className="absolute inset-0 bg-black/60"
            onClick={!tokenSubmitting ? () => setShowTokenModal(false) : undefined}
            aria-hidden="true"
          />

          {/* Panel */}
          <div
            className="
              relative w-full max-w-md
              rounded-t-card sm:rounded-card
              bg-primary-dark
              border border-border-default
              animate-slide-up
            "
            style={{
              maxHeight: 'calc(var(--tg-viewport-stable-height, 100dvh) - 16px)',
              overflowY: 'auto',
              background: 'var(--color-bg-primary-dark, #0A0A0A)',
            }}
          >
            {/* Header */}
            <div
              className="
                flex items-center justify-between
                px-4 py-3
                border-b
              "
              style={{ borderColor: 'var(--color-border-default)' }}
            >
              <h2
                className="
                  truncate text-heading-sm font-semibold
                "
                style={{ color: 'var(--color-text-primary)' }}
              >
                🔐 Код авторизации
              </h2>
              <button
                onClick={() => !tokenSubmitting && setShowTokenModal(false)}
                className="
                  rounded-sm p-1
                  transition-colors duration-fast
                  hover:bg-surface/50
                  focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber
                  active:scale-95
                "
                aria-label="Закрыть"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M4 4L12 12M12 4L4 12"
                    stroke="var(--color-text-muted)"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </div>

            {/* Content */}
            <div className="px-4 py-3 space-y-3">
              {/* Instructions */}
              <div
                className="
                  rounded-md px-3 py-2
                  bg-surface
                "
                style={{ backgroundColor: 'var(--color-bg-surface)' }}
              >
                <p
                  className="text-body-sm whitespace-pre-line"
                  style={{ color: 'var(--color-text-primary)' }}
                >
                  {oauthInstructions || 'Разрешите доступ на странице Яндекса, скопируйте код авторизации и вставьте его ниже.'}
                </p>
              </div>

              {/* Token input */}
              <div className="space-y-2">
                <label
                  className="text-body-sm font-medium"
                  style={{ color: 'var(--color-text-primary)' }}
                >
                  Код авторизации
                </label>
                <input
                  type="text"
                  value={oauthToken}
                  onChange={(e) => setOauthToken(e.target.value)}
                  placeholder="Вставьте код со страницы Яндекса"
                  className="
                    w-full rounded-md px-3 py-2
                    border
                    text-body-sm
                    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber
                  "
                  style={{
                    color: 'var(--color-text-primary)',
                    borderColor: 'var(--color-border-default)',
                    backgroundColor: 'var(--color-bg-surface)',
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !tokenSubmitting) {
                      handleStoreToken();
                    }
                  }}
                  disabled={tokenSubmitting}
                  aria-label="Код авторизации от Yandex"
                />
              </div>

              {/* Submit button */}
              <button
                onClick={handleStoreToken}
                disabled={tokenSubmitting || !oauthToken.trim()}
                className="
                  w-full rounded-card px-4 py-2
                  text-body-sm font-medium
                  transition-all duration-fast
                  hover:opacity-90 active:scale-95
                  focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber
                  disabled:opacity-50
                "
                style={{
                  backgroundColor: 'var(--color-accent-amber)',
                  color: '#000',
                }}
                aria-label="Подключить календарь"
              >
                {tokenSubmitting ? 'Подключение...' : '✓ Подключить'}
              </button>

              {/* Ссылка на авторизацию Яндекса. Раньше здесь был голый
                  oauth.yandex.ru/verification_code: без параметров authorize
                  Яндекс не показывает код, и человек попадал на пустую
                  страницу. Ведём на полную ссылку из /api/calendar/connect. */}
              {oauthUrl && (
                <a
                  href={oauthUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="
                    block text-center text-body-sm
                    transition-colors duration-fast
                    hover:underline
                  "
                  style={{ color: 'var(--color-accent-amber)' }}
                >
                  Страница Яндекса не открылась? Открыть её заново →
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {/* CalDAV app password modal (CAL-08) */}
      {showPasswordModal && (
        <div
          className="fixed inset-x-0 z-modal flex items-end justify-center sm:items-center pb-safe-bottom pt-safe-top"
          role="dialog"
          aria-modal="true"
          aria-label="Пароль приложения Яндекс"
        >
          <div
            className="absolute inset-0 bg-black/60"
            onClick={!passwordSubmitting ? () => setShowPasswordModal(false) : undefined}
            aria-hidden="true"
          />
          <div
            className="relative w-full max-w-md rounded-t-card sm:rounded-card border animate-slide-up"
            style={{
              maxHeight: 'calc(var(--tg-viewport-stable-height, 100dvh) - 16px)',
              overflowY: 'auto',
              background: 'var(--color-bg-primary-dark, #0A0A0A)',
              borderColor: 'var(--color-border-default)',
            }}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--color-border-default)' }}>
              <h2 className="flex items-center gap-2 text-heading-sm font-semibold" style={{ color: 'var(--color-text-primary)' }}>
                <IconKey
                  size={16}
                  stroke={1.75}
                  className="flex-none"
                  style={{ color: 'var(--color-accent-amber)' }}
                  aria-hidden="true"
                />
                Пароль приложения
</h2>
              <button
                onClick={() => !passwordSubmitting && setShowPasswordModal(false)}
                className="rounded-sm p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber"
                aria-label="Закрыть"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M4 4L12 12M12 4L4 12" stroke="var(--color-text-muted)" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="px-4 py-3 space-y-3">
              <div className="rounded-md px-3 py-2" style={{ backgroundColor: 'var(--color-bg-surface)' }}>
                <p className="text-body-sm whitespace-pre-line" style={{ color: 'var(--color-text-primary)' }}>
                  {'Яндекс не даёт читать календарь по OAuth-токену — нужен отдельный пароль.\n\n1. Откройте Яндекс ID → Пароли приложений\n2. Создайте пароль типа «Календарь»\n3. Вставьте его сюда — пароль показывается один раз'}
                </p>
              </div>

              <div className="space-y-2">
                <label className="text-body-sm font-medium" style={{ color: 'var(--color-text-primary)' }}>
                  Пароль приложения
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={caldavPassword}
                    onChange={(e) => setCaldavPassword(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !passwordSubmitting) void handleSavePassword(passwordTargetConnection); }}
                    disabled={passwordSubmitting}
                    autoComplete="off"
                    placeholder="Вставьте пароль приложения"
                    className="w-full rounded-md px-3 py-2 pr-10 border text-body-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber"
                    style={{
                      color: 'var(--color-text-primary)',
                      borderColor: 'var(--color-border-default)',
                      backgroundColor: 'var(--color-bg-surface)',
                    }}
                    aria-label="Пароль приложения Яндекс"
                  />
                  <button
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber"
                    aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <path d="M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8z" stroke="var(--color-text-muted)" strokeWidth="1.2" />
                      <circle cx="8" cy="8" r="2" stroke="var(--color-text-muted)" strokeWidth="1.2" />
                    </svg>
                  </button>
                </div>
              </div>

              {passwordError && (
                <p className="text-body-xs" style={{ color: 'var(--color-error)' }}>{passwordError}</p>
              )}

              <button
                onClick={() => void handleSavePassword(passwordTargetConnection)}
                disabled={passwordSubmitting || !caldavPassword.trim()}
                className="w-full rounded-card px-4 py-2 text-body-sm font-medium transition-all duration-fast hover:opacity-90 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-amber disabled:opacity-50"
                style={{ backgroundColor: 'var(--color-accent-amber)', color: '#000' }}
                aria-label="Сохранить пароль"
              >
                {passwordSubmitting ? 'Сохранение...' : '✓ Сохранить и синхронизировать'}
              </button>

              <a
                href="https://id.yandex.ru/security/apppasswords"
                target="_blank"
                rel="noopener noreferrer"
                className="block text-center text-body-sm transition-colors duration-fast hover:underline"
                style={{ color: 'var(--color-accent-amber)' }}
              >
                Открыть пароли приложений →
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function CalendarPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full min-h-dvh">
          <OrbitLoader />
        </div>
      }
    >
      <CalendarContent />
    </Suspense>
  );
}
