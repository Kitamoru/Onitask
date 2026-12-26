'use client';

import React, { useState, useEffect } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { OrbitLoader } from '@/components/shared/OrbitLoader';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { useTelegramContext } from '@/components/shared/TelegramProvider';
import { markPerf, reportPerf } from '@/lib/perf/timings';
import { USER_STATUSES, formatUserStatus } from '@/lib/userStatuses';
import { getCurrentInitData } from '@/lib/telegramInitData';
import { useData } from '@/contexts/DataContext';
import { TasksImportExportSheet } from '@/components/settings/TasksImportExportSheet';

/**
 * Settings page — Figma node 65:14537 "settings".
 *
 * Layout structure:
 * 1. personal — avatar (104×104), username @kitamoru, plan badge, status row
 * 2. workspace-settings — heading "Рабочее пространство" + button group (MCP, Colleagues)
 * 3. other — heading "Прочее" + rows (Language, Support)
 * 4. bottom-filler — 64px safe area
 */

// ─── Chevron Right Icon (inline SVG matching Figma 176:23190) ──────────────

function ChevronRightIcon({ className = '' }: { className?: string }) {
  return (
    <svg
      className={className}
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M7.5 15L12.5 10L7.5 5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── Telegram Brand Icon (inline SVG matching Figma 424:32061) ─────────────

function TelegramIcon({ className = '' }: { className?: string }) {
  return (
    <svg
      className={className}
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.64 6.8c-.15 1.58-.8 5.42-1.13 7.19-.14.75-.42 1-.68 1.03-.58.05-1.02-.38-1.58-.75-.88-.58-1.38-.94-2.23-1.5-.99-.65-.35-1.01.22-1.59.15-.15 2.71-2.48 2.76-2.69a.2.2 0 0 0-.05-.18c-.06-.05-.14-.03-.21-.02-.09.02-1.49.95-4.22 2.79-.4.27-.76.41-1.08.4-.36-.01-1.04-.2-1.55-.37-.63-.2-1.12-.31-1.08-.66.02-.18.27-.36.74-.55 2.92-1.27 4.86-2.11 5.83-2.51 2.78-1.16 3.35-1.36 3.73-1.36.08 0 .27.02.39.12.1.08.13.19.14.27-.01.06.01.24 0 .38Z"
        fill="currentColor"
      />
    </svg>
  );
}

// ─── Section Heading ────────────────────────────────────────────────────────

function SectionHeading({ title }: { title: string }) {
  return (
    <div className="flex items-center gap-2">
      <div
        className="rounded-full bg-accent-amber"
        style={{ width: '2px', height: '18px' }}
      />
      <span
        className="font-display font-medium"
        style={{
          fontSize: '16px',
          lineHeight: '20px',
          color: 'var(--color-text-primary, #FAFAFA)',
        }}
      >
        {title}
      </span>
    </div>
  );
}

// ─── Gray Row Component ─────────────────────────────────────────────────────

interface GrayRowProps {
  label: string;
  value: string;
  trailingIcon?: 'chevron' | 'telegram';
  onClick?: () => void;
}

function GrayRow({ label, value, trailingIcon = 'chevron', onClick }: GrayRowProps) {
  const clipPath = `polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)`;
  const borderRadius = '0 4px 0 4px';

  return (
    <div
      className="relative"
      style={{
        clipPath,
        borderRadius,
        background: 'var(--color-line)', // цвет рамки
        padding: '1px',                 // толщина рамки
        width: '100%',
        minHeight: '48px',
      }}
    >
      <button
        onClick={onClick}
        className="flex items-center justify-between w-full hover:bg-white/[0.03] active:bg-white/[0.06] transition-colors"
        style={{
          clipPath,
          borderRadius,
          background: '#101010',         // ← исправлено
          minHeight: 'inherit',
          width: '100%',
          border: 'none',
          outline: 'none',
          cursor: 'pointer',
          padding: '12px',
        }}
      >
        <span
          className="font-display font-medium"
          style={{
            fontSize: '16px',
            lineHeight: '20px',
            color: 'var(--color-text-primary, #FAFAFA)',
          }}
        >
          {label}
        </span>
        <span
          className="font-display font-medium flex items-center gap-1"
          style={{
            fontSize: '16px',
            lineHeight: '20px',
            color: 'var(--color-text-primary, #FAFAFA)',
          }}
        >
          {value}
          {trailingIcon === 'chevron' ? <ChevronRightIcon /> : <TelegramIcon />}
        </span>
      </button>
    </div>
  );
}

// ─── Action Button ──────────────────────────────────────────────────────────

interface ActionButtonProps {
  label: string;
  onClick?: () => void;
}

function ActionButton({ label, onClick }: ActionButtonProps) {
  const clipPath = `polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)`;
  const borderRadius = '0 4px 0 4px';

  return (
    <div
      className="relative"
      style={{
        clipPath,
        borderRadius,
        background: 'var(--color-line)',
        padding: '1px',
        width: '100%',
        minHeight: '42px',
      }}
    >
      <button
        onClick={onClick}
        className="flex items-center justify-between w-full hover:bg-white/[0.03] active:bg-white/[0.06] transition-colors"
        style={{
          clipPath,
          borderRadius,
          background: '#101010',         // ← исправлено
          minHeight: 'inherit',
          width: '100%',
          border: 'none',
          outline: 'none',
          cursor: 'pointer',
          padding: '12px',
        }}
      >
        <span
          className="font-display font-medium"
          style={{
            fontSize: '14px',
            lineHeight: '18px',
            color: 'var(--color-text-primary, #FAFAFA)',
          }}
        >
          {label}
        </span>
        <div
          className="text-text-muted group-hover:text-text-primary transition-colors"
          style={{ flexShrink: 0 }}
        >
          <ChevronRightIcon />
        </div>
      </button>
    </div>
  );
}

// ─── Avatar Component ──────────────────────────────────────────────────────

function UserAvatar({ username, telegramPhotoUrl }: { username: string; telegramPhotoUrl?: string }) {
  const initial = username.replace('@', '').charAt(0).toUpperCase();
  // Единственное состояние — «картинка не загрузилась». Видимость аватара от
  // него НЕ зависит: раньше был `opacity: loaded ? 1 : 0` с `loaded` из onLoad,
  // и кэшированная картинка (повторный заход на страницу) монтировалась с
  // complete === true, из-за чего load уже прошёл и обработчик не срабатывал —
  // `loaded` навсегда оставался false, и аватар был не виден (регрессия после
  // b6ab131). Поэтому fade убран: картинка либо есть, либо сорвалась, а
  // кэшированная отрисуется сразу, без ожидания события.
  const [failed, setFailed] = useState(false);

  // Аватар приходит с CDN Telegram (t.me/i/userpic/...) и грузится строго
  // через <img src>: это no-cors загрузка, для которой CDN не обязан слать
  // Access-Control-Allow-Origin. fetch() здесь неприменим — он работает в
  // CORS-режиме, на этом CDN всегда падает, и аватар не рендерился вовсе
  // (регрессия c313cb6). Отсюда же — кэшировать байты на клиенте нельзя:
  // прочитать их можно только с CORS или через свой same-origin прокси.
  const showPhoto = Boolean(telegramPhotoUrl) && !failed;

  return (
    <div
      className="relative overflow-hidden"
      style={{
        width: '104px',
        height: '104px',
        borderRadius: '4px',
        backgroundColor: 'var(--color-bg-secondary, #1A1A1A)',
      }}
    >
      {/* Буква-заглушка рисуется ВСЕГДА базовым слоем: пока едет сеть (или если
          картинки нет вовсе) пользователь видит букву, а не пустой чёрный
          квадрат. Раньше img рисовался один, а onError делал display:none —
          бокс 104×104 оставался пустым навсегда. */}
      <div
        className="absolute inset-0 flex items-center justify-center text-white text-3xl font-medium"
        aria-hidden={showPhoto}
      >
        {initial}
      </div>
      {showPhoto && (
        <img
          src={telegramPhotoUrl}
          alt={username}
          width={104}
          height={104}
          decoding="async"
          fetchPriority="high"
          onError={() => setFailed(true)}
          onLoad={() => {
            // Только метрика, на видимость не влияет. Аватар — фаза ПОСЛЕ
            // снятия лоадера, а дедуп-метка reportPerf к этому моменту уже
            // стоит (её ставит AuthLoader на boot), поэтому отчёт шлём с
            // force — иначе марка молча потерялась бы.
            markPerf('avatar:load');
            reportPerf({ force: true });
          }}
          className="absolute inset-0 h-full w-full object-cover"
        />
      )}
    </div>
  );
}

// ─── Plan Badge ─────────────────────────────────────────────────────────────

function PlanBadge() {
  return (
    <div
      className="inline-flex items-center px-2 py-1 rounded-[4px]"
      style={{
        backgroundColor: 'rgba(245, 158, 11, 0.2)',
        border: '1px solid #F59E0B',
      }}
    >
      <span
        className="font-display font-medium"
        style={{
          fontFamily: 'var(--font-family-display, system-ui, sans-serif)',
          fontSize: '12px',
          lineHeight: '14px',
          fontWeight: 500,
          color: '#FFFFFF',
        }}
      >
        free
      </span>
    </div>
  );
}

// ─── Main Settings Content ──────────────────────────────────────────────────

function SettingsContent() {
  const searchParams = useSearchParams();
  const workspaceId = searchParams.get('workspace_id') ?? '';
  const router = useRouter();

  const { user } = useTelegramContext();
  const { state } = useData();
  // Активное пространство: ?workspace_id= → стор активной доски → первая доска.
  const effectiveWorkspaceId =
    workspaceId || state.activeWorkspaceId || state.workspaces.items[0]?.id || '';
  const [importExportOpen, setImportExportOpen] = useState(false);

  const username = typeof user?.username === 'string' ? '@' + user.username : '@kitamoru';
  const telegramPhotoUrl = typeof user?.photo_url === 'string' ? user.photo_url : undefined;

  // ─── Пользовательский статус (profiles.status, общий на все доски) ────────
  const [statusKey, setStatusKey] = useState<string | null>(null);
  const [statusPickerOpen, setStatusPickerOpen] = useState(false);
  const [statusSaving, setStatusSaving] = useState(false);

  useEffect(() => {
    const initData = getCurrentInitData();
    if (!initData) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/profile/status', {
          headers: { 'x-init-data': initData },
        });
        if (!res.ok) return;
        const body = (await res.json()) as { status?: string | null };
        if (!cancelled && typeof body.status === 'string') setStatusKey(body.status);
      } catch (err) {
        console.error('settings: status load failed', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleStatusSelect = async (next: string | null) => {
    if (statusSaving) return;
    const previous = statusKey;
    // Оптимистично: строка «Статус» меняется сразу, шторка закрывается.
    setStatusKey(next);
    setStatusPickerOpen(false);
    setStatusSaving(true);
    try {
      const initData = getCurrentInitData();
      const res = await fetch('/api/profile/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next, init_data: initData }),
      });
      if (!res.ok) throw new Error('status_update_failed');
      const body = (await res.json()) as { status?: string | null };
      // Сервер — источник истины: если он вернул не то, что мы выбрали, показываем его.
      setStatusKey(typeof body.status === 'string' ? body.status : null);
    } catch (err) {
      console.error('settings: status update failed', err);
      setStatusKey(previous);
      alert('Не удалось сохранить статус');
    } finally {
      setStatusSaving(false);
    }
  };

  const handleMcpClick = () => {
    router.push('/settings/mcp');
  };

  const handleColleaguesClick = () => {
    router.push('/settings/colleagues');
  };

  const handleLanguageClick = () => {
    console.log('Open language picker');
    // TODO: open language picker
  };

  const handleSupportClick = () => {
    window.open('https://t.me/onitaskhub/3', '_blank');
  };

  return (
    <>
    <main
      className="min-h-[var(--tg-viewport-stable-height,100dvh)]"
      style={{
        background: 'var(--color-bg-primary-dark, #0A0A0A)',
        paddingTop: 'max(64px, var(--tg-content-safe-top, 0px))',
        paddingBottom: 'calc(var(--size-bottom-menu-height, 96px) + 16px)',
      }}
    >
      <div className="flex flex-col gap-6 px-4 pb-[64px] pt-6">
        {/* ═══ PERSONAL SECTION ═══ */}
        <div className="flex flex-col items-center gap-4 w-full">
          <UserAvatar username={username} telegramPhotoUrl={telegramPhotoUrl} />
          <div className="flex items-center gap-2 w-full justify-center flex-wrap">
            <span
              className="font-display font-medium truncate"
              style={{
                fontSize: '20px',
                lineHeight: '24px',
                color: 'var(--color-bg-light, #FAFAFA)',
              }}
            >
              {username}
            </span>
            <PlanBadge />
          </div>
          <GrayRow
            label="Статус"
            value={formatUserStatus(statusKey)}
            onClick={() => setStatusPickerOpen(true)}
          />
        </div>

        {/* ═══ WORKSPACE SETTINGS SECTION ═══ */}
        <div className="flex flex-col gap-3 w-full">
          <SectionHeading title="Рабочее пространство" />
          <div className="flex flex-col gap-2">
            <ActionButton label="Подключение MCP" onClick={handleMcpClick} />
            <ActionButton label="Мои коллеги" onClick={handleColleaguesClick} />
            <ActionButton
              label="Импорт и экспорт"
              onClick={() => setImportExportOpen(true)}
            />
          </div>
        </div>

        {/* ═══ OTHER SECTION ═══ */}
        <div className="flex flex-col gap-3 w-full">
          <SectionHeading title="Прочее" />
          <GrayRow
            label="Язык"
            value="🇷🇺 Русский"
            onClick={handleLanguageClick}
          />
          <GrayRow
            label="Техподдержка"
            value="Написать"
            trailingIcon="telegram"
            onClick={handleSupportClick}
          />
        </div>

        {/* ═══ BOTTOM FILLER ═══ */}
        <div
          className="w-full"
          style={{ height: '64px', background: 'var(--color-bg-primary-dark, #0A0A0A)' }}
        />
      </div>
    </main>

    {/* Выбор статуса: пресеты + сброс. Пишется в profiles.status через /api/profile/status */}
    <BottomSheet open={statusPickerOpen} onClose={() => setStatusPickerOpen(false)}>
      <div className="flex flex-col gap-2 px-4 pb-6 pt-2">
        <span
          className="font-display font-medium"
          style={{
            fontSize: '16px',
            lineHeight: '20px',
            color: 'var(--color-text-primary, #FAFAFA)',
          }}
        >
          Статус
        </span>
        {USER_STATUSES.map((status) => {
          const selected = statusKey === status.key;
          return (
            <button
              key={status.key}
              type="button"
              onClick={() => void handleStatusSelect(status.key)}
              aria-pressed={selected}
              className="flex items-center justify-between w-full hover:bg-white/[0.03] active:bg-white/[0.06] transition-colors"
              style={{
                background: selected ? 'rgba(245, 158, 11, 0.12)' : '#101010',
                border: `1px solid ${selected ? '#F59E0B' : 'var(--color-line)'}`,
                borderRadius: '0 4px 0 4px',
                padding: '12px',
                cursor: 'pointer',
              }}
            >
              <span
                className="font-display font-medium flex items-center gap-2"
                style={{
                  fontSize: '16px',
                  lineHeight: '20px',
                  color: 'var(--color-text-primary, #FAFAFA)',
                }}
              >
                <span aria-hidden="true">{status.emoji}</span>
                {status.label}
              </span>
              {selected && (
                <span aria-hidden="true" style={{ color: '#F59E0B', fontSize: '16px' }}>
                  ✓
                </span>
              )}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => void handleStatusSelect(null)}
          aria-pressed={statusKey === null}
          className="flex items-center justify-between w-full hover:bg-white/[0.03] active:bg-white/[0.06] transition-colors"
          style={{
            background: '#101010',
            border: '1px solid var(--color-line)',
            borderRadius: '0 4px 0 4px',
            padding: '12px',
            cursor: 'pointer',
          }}
        >
          <span
            className="font-display font-medium"
            style={{
              fontSize: '16px',
              lineHeight: '20px',
              color: 'var(--color-text-muted, #8B8B8B)',
            }}
          >
            Без статуса
          </span>
        </button>
      </div>
    </BottomSheet>

    <TasksImportExportSheet
      open={importExportOpen}
      onClose={() => setImportExportOpen(false)}
      workspaceId={effectiveWorkspaceId || undefined}
    />
    </>
  );
}

/**
 * Settings page with Suspense boundary for useSearchParams().
 */
export default function SettingsPage() {
  return (
    <React.Suspense
      fallback={
        <div
          className="flex items-center justify-center min-h-dvh"
          style={{ background: 'var(--color-bg-primary-dark, #0A0A0A)' }}
        >
          <OrbitLoader />
        </div>
      }
    >
      <SettingsContent />
    </React.Suspense>
  );
}