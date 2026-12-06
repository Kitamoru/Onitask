'use client';

import React, { useEffect, useState } from 'react';
import { OrbitLoader } from '@/components/shared/OrbitLoader';
import type { ColleaguesView } from '@/lib/colleaguesView';

/**
 * «Мои коллеги» — зеркало ростера бота, только чтение.
 *
 * Экран отвечает на вопрос, который иначе нечем задать: почему бот ответил
 * «участник не найден». Бот узнаёт людей по точному workers.display_name, а
 * переименовать чужого коллегу нельзя — единственный рычаг это описание
 * доски («кто есть кто»), поэтому доски без описания показаны отдельно.
 *
 * Кнопок, которые что-то пишут, здесь нет намеренно: экран показывает
 * состояние, а меняется оно в доске.
 */

const CARD_CLIP =
  'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)';
const CARD_RADIUS = '0 4px 0 4px';

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        clipPath: CARD_CLIP,
        borderRadius: CARD_RADIUS,
        background: 'var(--color-line)',
        padding: '1px',
        width: '100%',
      }}
    >
      <div
        style={{
          clipPath: CARD_CLIP,
          borderRadius: CARD_RADIUS,
          background: '#101010',
          padding: '12px',
        }}
      >
        {children}
      </div>
    </div>
  );
}

function SectionHeading({ title }: { title: string }) {
  return (
    <div className="flex items-center gap-2">
      <div className="rounded-full bg-accent-amber" style={{ width: '2px', height: '18px' }} />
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

function Muted({ children }: { children: React.ReactNode }) {
  return (
    <span
      className="font-display"
      style={{
        fontSize: '12px',
        lineHeight: '16px',
        color: 'var(--color-text-muted, #8B8B8B)',
      }}
    >
      {children}
    </span>
  );
}

function ColleaguesContent() {
  const [view, setView] = useState<ColleaguesView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const initData =
      typeof window !== 'undefined'
        ? (
            window as unknown as { Telegram?: { WebApp?: { initData?: string } } }
          ).Telegram?.WebApp?.initData
        : undefined;
    if (!initData) {
      setFailed(true);
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/colleagues', { headers: { 'x-init-data': initData } });
        if (!res.ok) throw new Error('colleagues_request_failed');
        const body = (await res.json()) as { success?: boolean; data?: ColleaguesView };
        if (cancelled) return;
        if (!body.success || !body.data) throw new Error('colleagues_bad_response');
        setView(body.data);
      } catch (err) {
        console.error('colleagues: load failed', err);
        if (!cancelled) setFailed(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  if (failed) {
    return (
      <Card>
        <Muted>Не удалось загрузить список коллег. Откройте страницу заново.</Muted>
      </Card>
    );
  }

  if (!view) {
    return (
      <div className="flex items-center justify-center" style={{ minHeight: '160px' }}>
        <OrbitLoader />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <Muted>
          Бот узнаёт коллег по имени из доски. Скажите имя так, как оно написано ниже — иначе
          событие создастся без него.
        </Muted>
      </Card>

      <div className="flex flex-col gap-3">
        <SectionHeading title="Коллеги" />
        {view.people.length === 0 ? (
          <Card>
            <Muted>В ваших досках пока нет других людей.</Muted>
          </Card>
        ) : (
          <div className="flex flex-col gap-2">
            {view.people.map((person) => (
              <Card key={`${person.displayName}|${person.boards.join(',')}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <span
                      className="font-display font-medium break-words"
                      style={{
                        fontSize: '16px',
                        lineHeight: '20px',
                        color: 'var(--color-text-primary, #FAFAFA)',
                      }}
                    >
                      {person.displayName}
                    </span>
                    {person.boards.length > 0 && <Muted>{person.boards.join(' · ')}</Muted>}
                  </div>
                  <span
                    className="font-display shrink-0"
                    style={{
                      fontSize: '12px',
                      lineHeight: '16px',
                      color: person.calendarConnected
                        ? 'var(--color-text-muted, #8B8B8B)'
                        : '#F59E0B',
                    }}
                  >
                    {person.calendarConnected ? 'календарь подключён' : 'нет календаря'}
                  </span>
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>

      {view.boardsWithoutContext.length > 0 && (
        <div className="flex flex-col gap-3">
          <SectionHeading title="Доски без описания" />
          <Card>
            <div className="flex flex-col gap-2">
              <Muted>
                В этих досках не написано, кто есть кто, поэтому бот не поймёт человека по имени
                «как в жизни». Добавьте описание в настройках доски.
              </Muted>
              <Muted>{view.boardsWithoutContext.join(' · ')}</Muted>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}

export default function ColleaguesPage() {
  return (
    <main
      className="min-h-[var(--tg-viewport-stable-height,100dvh)]"
      style={{
        background: 'var(--color-bg-primary-dark, #0A0A0A)',
        paddingTop: 'max(64px, var(--tg-content-safe-top, 0px))',
        paddingBottom: 'calc(var(--size-bottom-menu-height, 96px) + 16px)',
      }}
    >
      <div className="flex flex-col gap-6 px-4 pb-[64px] pt-6">
        <React.Suspense
          fallback={
            <div className="flex items-center justify-center" style={{ minHeight: '160px' }}>
              <OrbitLoader />
            </div>
          }
        >
          <ColleaguesContent />
        </React.Suspense>
      </div>
    </main>
  );
}

