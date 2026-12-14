'use client';

import { useEffect } from 'react';
import { BUILD_SHA } from '@/lib/buildInfo';
import { reportClientError } from '@/lib/clientErrorReport';

function stringifyArg(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * ВРЕМЕННЫЙ перехват клиентских ошибок (удалить после починки).
 *
 * Подписка делается НА УРОВНЕ МОДУЛЯ, а не в useEffect: ошибка гидратации
 * случается до первого коммита, и слушатель из эффекта её не видит. Поэтому
 * же и console.error перехватывается: React кладёт туда и текст ошибки, и
 * стек компонентов.
 */
function install(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { __onitaskDiagInstalled?: boolean };
  if (w.__onitaskDiagInstalled) return;
  w.__onitaskDiagInstalled = true;

  const originalError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    try {
      const text = args.map(stringifyArg).join(' | ').slice(0, 3000);
      if (text) reportClientError({ ev: 'console.error', text, build: BUILD_SHA });
    } catch {
      /* диагностика не должна ломать приложение */
    }
    originalError(...args);
  };

  // В адрес не пишем hash и query: в Telegram WebApp там лежит init_data —
  // это credential, и в серверном логе ему не место.
  const safeHref = () => window.location.origin + window.location.pathname;

  window.addEventListener('error', (event: ErrorEvent) => {
    reportClientError({
      ev: 'error',
      message: String(event.message ?? ''),
      stack: String(event.error?.stack ?? ''),
      source: String(event.filename ?? ''),
      line: event.lineno ?? null,
      href: safeHref(),
    });
  });

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason as unknown;
    reportClientError({
      ev: 'rejection',
      message: String(reason instanceof Error ? reason.message : reason),
      stack: String(reason instanceof Error ? reason.stack : ''),
      href: safeHref(),
    });
  });
}

install();

export function ClientErrorBeacon() {
  useEffect(() => {
    const safeHref = window.location.origin + window.location.pathname;
    reportClientError({ ev: 'mount', href: safeHref, build: BUILD_SHA });
    const beat = setInterval(() => {
      reportClientError({ ev: 'hb', href: safeHref, build: BUILD_SHA });
    }, 10_000);
    return () => clearInterval(beat);
  }, []);

  return null;
}
