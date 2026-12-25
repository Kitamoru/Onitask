/**
 * Лёгкая диагностика открытия шторки при клавиатуре (Этап 0 плана).
 *
 * Включается только явно: ?debug=keyboard в URL или
 * localStorage['onitask_debug_keyboard'] = '1'. Тогда пишет таймлайн в
 * sessionStorage и window.__onitaskKeyboardTrace, а по завершении сценария
 * отправляет его в /api/debug/boot (reason: keyboard-trace). Без флага — no-op.
 */

import { reportScreenState } from './screenReport';

export interface KeyboardTraceEntry {
  t: number;
  event: string;
  [key: string]: unknown;
}

const STORAGE_KEY = 'onitask_keyboard_trace';
const FLAG_KEY = 'onitask_debug_keyboard';
const MAX_ENTRIES = 60;

export function keyboardTraceEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('debug') === 'keyboard') return true;
    return window.localStorage.getItem(FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

export function traceKeyboard(event: string, data?: Record<string, unknown>): void {
  if (!keyboardTraceEnabled()) return;
  try {
    let entries: KeyboardTraceEntry[] = [];
    try {
      const raw = window.sessionStorage.getItem(STORAGE_KEY);
      entries = raw ? (JSON.parse(raw) as KeyboardTraceEntry[]) : [];
      if (!Array.isArray(entries)) entries = [];
    } catch {
      entries = [];
    }
    entries.push({ t: Math.round(performance.now()), event, ...(data ?? {}) });
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
    } catch {
      /* квота/приватный режим — остаётся в window */
    }
    (window as unknown as { __onitaskKeyboardTrace?: KeyboardTraceEntry[] }).__onitaskKeyboardTrace =
      entries;
  } catch {
    /* диагностика не должна ломать приложение */
  }
}

export function readKeyboardTrace(): KeyboardTraceEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as KeyboardTraceEntry[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function flushKeyboardTrace(extra?: Record<string, unknown>): void {
  if (!keyboardTraceEnabled()) return;
  try {
    const entries = readKeyboardTrace();
    if (entries.length === 0) return;
    reportScreenState({
      reason: 'keyboard-trace',
      entries: entries.slice(-MAX_ENTRIES),
      ...(extra ?? {}),
    });
  } catch {
    /* ignore */
  }
}
