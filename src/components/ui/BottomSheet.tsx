'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { dismissKeyboard } from '@/lib/telegramKeyboard';
import { traceKeyboard } from '@/lib/keyboardTrace';
import { getFullViewportHeight } from '@/lib/telegramViewport';
import {
  initialSheetHeight,
  nextSheetHeight,
  type ViewportMetrics,
} from '@/lib/sheetViewport';

/** Pull past this distance (or 15% of height, whichever is smaller) to dismiss */
const CLOSE_SWIPE_THRESHOLD = 120;
/** Gestures starting within this strip from the top always drag-to-close */
const HANDLE_ZONE_HEIGHT = 48;
/** Prevent pulling the sheet more than 60% of its height down */
const MAX_DRAG_RATIO = 0.6;
/** Fling velocity (px/ms) that dismisses the sheet regardless of distance */
const FLING_VELOCITY = 0.5;
/** Telegram-style easing for the settle/return animation (matches SwipeableTaskCard) */
const SETTLE_EASING = 'cubic-bezier(0.25, 0.46, 0.45, 0.94)';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * Высота «хрома» панели над контентом: drag handle = pt-2 + h-1 + pb-2 = 20px.
 * Единственный источник правды для «закреплённой» зоны поверх контента:
 * от неё считается потолок контентной высоты (SHEET_CONTENT_MAX_HEIGHT) и
 * верхний офсет sticky-шапок внутри панели (`top: SHEET_CHROME_HEIGHT_PX`) —
 * так шапка липнет на своём стартовом месте, а не к самой кромке шторки.
 */
export const SHEET_CHROME_HEIGHT_PX = 20;

/**
 * Потолок высоты контентной зоны шторки: потолок панели (`--sheet-max-h`)
 * минус chrome (drag handle). Нужен контенту, который должен занять ровно
 * доступную высоту — например, вкладка «Комментарии» в TaskViewEdit
 * (фиксированная высота → composer прижат к нижней кромке шторки).
 * Панель отдаёт сам потолок как `--sheet-max-h`, поэтому формула не дублируется.
 */
export const SHEET_CONTENT_MAX_HEIGHT = `calc(var(--sheet-max-h, 100dvh) - ${SHEET_CHROME_HEIGHT_PX}px)`;

/** Ref-count открытых BottomSheet для блокировки скролла body (см. useEffect ниже) */
let bodyScrollLockCount = 0;

/**
 * BottomSheet — slide-up panel with backdrop overlay.
 * Uses a portal to render at the document body level.
 * Animates in/out with CSS transitions.
 *
 * - Swipe down on the drag handle / top zone (or from scroll-top) to dismiss,
 *   even when the backdrop isn't reachable (e.g. a long task list).
 * - The drag offset is written to the `--sheet-y` CSS variable directly on the
 *   DOM inside requestAnimationFrame (no React re-render per frame) for smooth
 *   60fps tracking. React state (`open`) is the single source of truth for the
 *   resting position: `--sheet-y: 0px` when open, `100%` when closed.
 * - A fast fling dismisses the sheet; a slow pull dismisses past the threshold.
 * - Keyboard: live `tg.viewportHeight` is written to `--sheet-viewport-height`
 *   (direct DOM write, no re-render) and the panel's max-height reads it
 *   WITHOUT any height transition — the sheet re-fits the moment Telegram
 *   reports the new visible area, so it doesn't jump while the keyboard
 *   slides in/out. Focused inputs are scrolled into view by the browser
 *   itself (native scroll-into-view over the live max-height).
 *
 * @param overlay - Optional React node rendered inside the sheet panel,
 *                  centered absolutely over the content (e.g. a loading spinner).
 *                  When provided, the sheet panel gains `position: relative`
 *                  so the overlay is positioned relative to the panel bounds.
 * @param keepMounted - When false, unmounts children while closed.
 *                      Default true — content stays mounted (cache/state survive).
 */
export function BottomSheet({
  open,
  onClose,
  children,
  stacked = false,
  preventSwipe = false,
    overlay,
  keepMounted = true,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  stacked?: boolean;
  /** When true, disables swipe-to-close gesture */
  preventSwipe?: boolean;
    /** Optional overlay rendered absolutely centered over the sheet content */
  overlay?: ReactNode;
  keepMounted?: boolean;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  // --- Живая высота видимой области Telegram → CSS-переменная напрямую в DOM ---
  // window.Telegram.WebApp.viewportHeight — единственный источник, которому
  // здесь можно доверять: событие viewportChanged прилетает раньше рамки
  // WebView и раньше visualViewport, и сразу с финальным значением (в обе
  // стороны). Пишем через ref.style.setProperty, а не setState — лишний
  // цикл рендера тут только добавляет задержку. maxHeight панели ссылается
  // на эту переменную БЕЗ transition — анимировать высоту нельзя: событие
  // приходит, когда клавиатура уже прошла часть пути, и любой transition в
  // итоге либо отстаёт, либо продолжает ехать после того, как клавиатура
  // встала. При правильном max-height сфокусированное поле докручивает сам
  // браузер (нативный scroll-into-view) — ручной ensureVisible не нужен.
  useIsomorphicLayoutEffect(() => {
    // Подписываемся только пока шторка открыта: закрытые экземпляры не должны
    // пересчитывать layout на событиях вьюпорта (их на FlowBoard много).
    if (!open) return;
    const tg = (
      window as unknown as {
        Telegram?: {
          WebApp?: {
            viewportHeight: number;
            viewportStableHeight: number;
            onEvent?: (
              name: string,
              cb: (e?: { isStateStable?: boolean }) => void,
            ) => void;
            offEvent?: (
              name: string,
              cb: (e?: { isStateStable?: boolean }) => void,
            ) => void;
          };
        };
      }
    )?.Telegram?.WebApp;
    const el = sheetRef.current;
    if (!el) return;

    const readMetrics = (): ViewportMetrics => ({
      viewportHeight:
        typeof tg?.viewportHeight === 'number' ? tg.viewportHeight : 0,
      viewportStableHeight:
        typeof tg?.viewportStableHeight === 'number'
          ? tg.viewportStableHeight
          : 0,
      fullHeight: getFullViewportHeight(),
      innerHeight: window.innerHeight,
    });

    // Пишем только при реальном изменении: лишняя запись CSS-переменной в
    // панель пересчитывает её layout.
    let lastHeight = 0;
    const applyHeightValue = (height: number) => {
      if (!(height > 0) || height === lastHeight) return;
      lastHeight = height;
      el.style.setProperty('--sheet-viewport-height', `${height}px`);
    };

    // Стартовая высота считается ДО анимации: если клавиатура ещё открыта
    // (открытие из поиска), берём полную высоту без клавиатуры и ждём её
    // закрытия, не меняя max-height посреди входной анимации. Раньше здесь был
    // таймер на 320 мс — он истекал раньше, чем заканчивалась анимация
    // клавиатуры, и шторка «дорастала» вторым движением.
    const metricsAtOpen = readMetrics();
    const plan = initialSheetHeight(metricsAtOpen);
    let waitingForKeyboardClose = plan.waitingForKeyboardClose;
    applyHeightValue(plan.height);
    traceKeyboard('sheet:open', {
      vh: metricsAtOpen.viewportHeight,
      stable: metricsAtOpen.viewportStableHeight,
      full: metricsAtOpen.fullHeight,
      height: plan.height,
      waitingForKeyboardClose,
      vv:
        typeof window !== 'undefined' && window.visualViewport
          ? window.visualViewport.height
          : null,
    });

    const handleViewportChanged = (e?: { isStateStable?: boolean }) => {
      // Промежуточные кадры анимации клавиатуры пропускаем: финальное
      // значение приходит стабильным событием.
      if (e && e.isStateStable === false) return;
      const m = readMetrics();
      const next = nextSheetHeight(m, waitingForKeyboardClose);
      waitingForKeyboardClose = next.waitingForKeyboardClose;
      applyHeightValue(next.height);
      traceKeyboard('sheet:viewport', {
        vh: m.viewportHeight,
        stable: m.viewportStableHeight,
        full: m.fullHeight,
        height: next.height,
        waitingForKeyboardClose,
      });
    };
    tg?.onEvent?.('viewportChanged', handleViewportChanged);
    return () => {
      tg?.offEvent?.('viewportChanged', handleViewportChanged);
    };
    // Зависимость от open: мост Telegram может загрузиться позже первого
    // маунта шторки — пересматриваем подписку при каждом открытии.
  }, [open]);

  // --- Начальный фокус (a11y): модальный оверлей должен получать фокус ---
  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() =>
      sheetRef.current?.focus({ preventScroll: true }),
    );
    return () => cancelAnimationFrame(id);
  }, [open]);

  const dragStartX = useRef<number | null>(null);
  const dragStartY = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const dragOffsetRef = useRef(0);
  const lastYRef = useRef(0);
  const lastTimeRef = useRef(0);
  const velocityRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const startedInHandleZone = useRef(false);
  // Только для переключения CSS-transition (один ре-рендер на начало/конец жеста)
  const [isDragging, setIsDragging] = useState(false);

  // Единая точка закрытия: сначала клавиатура (синхронно, до DOM-мутаций),
  // затем колбэк родителя. Покрывает все внутренние пути: backdrop, drag, Escape.
  const requestClose = useCallback(() => {
    dismissKeyboard();
    onClose();
  }, [onClose]);

  // Apply the drag offset to the `--sheet-y` CSS variable directly on the DOM
  // inside rAF — no React re-render per touchmove, keeps the sheet smooth even
  // on low-end devices. React's inline `--sheet-y` (open/closed) is the resting
  // position; this temporarily overrides it during the drag gesture.
  const applyDrag = useCallback((offset: number) => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const el = sheetRef.current;
      if (!el) return;
      el.style.setProperty('--sheet-y', offset > 0 ? `${offset}px` : '0px');
    });
  }, []);

  // Swipe-down-to-close — native (non-passive) listeners so we can
  // preventDefault and stop the list from scrolling while dragging.
  useEffect(() => {
    if (!open || preventSwipe) return;
    const el = sheetRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => {
      const startX = e.touches[0].clientX;
      const startY = e.touches[0].clientY;
      const rect = el.getBoundingClientRect();
      const inHandleZone = startY - rect.top <= HANDLE_ZONE_HEIGHT;

      startedInHandleZone.current = inHandleZone;
      dragStartX.current = startX;
      dragStartY.current = startY;
      lastYRef.current = startY;
      lastTimeRef.current = performance.now();
      velocityRef.current = 0;
      draggingRef.current = inHandleZone && el.scrollTop <= 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (dragStartY.current === null || dragStartX.current === null) return;

      const x = e.touches[0].clientX;
      const y = e.touches[0].clientY;
      const deltaX = x - dragStartX.current;
      const deltaY = y - dragStartY.current;
      const now = performance.now();
      const dt = now - lastTimeRef.current;

      if (dt > 0) {
        velocityRef.current = (y - lastYRef.current) / dt;
      }
      lastYRef.current = y;
      lastTimeRef.current = now;

      // Axis lock: if the gesture is predominantly horizontal (a task-card
      // swipe), yield to the card and do NOT claim the gesture for closing the
      // sheet. This prevents accidental sheet dismissal while swiping a card.
      if (Math.abs(deltaX) > Math.abs(deltaY)) {
        draggingRef.current = false;
        return;
      }

      // List isn't at the top — let it scroll instead of closing the sheet
      if (el.scrollTop > 0) {
        draggingRef.current = false;
        return;
      }

      if (!draggingRef.current) {
        // Only claim the gesture if it started in the handle zone. Without this
        // guard, a short (non-scrollable) content — e.g. the «Комментарии» tab
        // where scrollTop is always 0 — would let any downward swipe anywhere on
        // the sheet close it, making the active close zone far too large.
        if (!startedInHandleZone.current) return;
        // Small dead zone before claiming the gesture
        if (deltaY <= 8) return;
        draggingRef.current = true;
        setIsDragging(true); // один ре-рендер на весь жест
      }

      if (deltaY <= 0) return;

      // Claim the gesture: stop the browser from scrolling/overscrolling.
      // Вертикальный жест валиден только в handle-зоне (touch-action: none),
      // поэтому preventDefault здесь работает и не конфликтует с пан-скроллом
      // контента (touch-action: pan-y на панели).
      e.preventDefault();
      dragOffsetRef.current = Math.min(deltaY, el.offsetHeight * MAX_DRAG_RATIO);
      applyDrag(dragOffsetRef.current);
    };

    const resetDrag = () => {
      dragStartX.current = null;
      dragStartY.current = null;
      draggingRef.current = false;
      dragOffsetRef.current = 0;
      velocityRef.current = 0;
      setIsDragging(false);
      applyDrag(0);
    };

    const onTouchEnd = () => {
      if (dragStartY.current === null) return;
      const offset = dragOffsetRef.current;
      const velocity = velocityRef.current;
      const wasDragging = draggingRef.current;
      resetDrag();

      const threshold = Math.min(CLOSE_SWIPE_THRESHOLD, el.offsetHeight * 0.15);
      if (wasDragging && (offset >= threshold || velocity > FLING_VELOCITY)) {
        requestClose();
      }
    };

    const onTouchCancel = () => {
      // System cancelled the gesture — just reset, do NOT close
      resetDrag();
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    el.addEventListener('touchcancel', onTouchCancel);

    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchCancel);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [open, requestClose, preventSwipe, applyDrag]);

  // Escape + страховка от «ложного» hardware-back.
  // Внимание: реальный hardware/gesture back внутри Telegram сюда НЕ
  // долетает — это отдельный Telegram.WebApp.BackButton с событием
  // back_button_pressed, а не keydown. Escape тут работает только для
  // десктоп-превью в обычном браузере.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, requestClose]);

  // Блокировка скролла body (iOS/Android WebView-safe) + страховка.
  // Ref-count: вложенные (stacked) шторки не снимают лок с body, пока открыт
  // родитель — иначе закрытие дочерней даёт «дыхание» фона (страница снова
  // скроллится под ещё открытой шторкой). position:fixed вместо
  // overflow:hidden — последний не удерживает тач-скролл в iOS Safari/WebView
  // до конца. scrollY сохраняем только на первом локе (0→1): при вложенных
  // шторках body уже зафиксирован и window.scrollY === 0.
  useEffect(() => {
    if (!open) return;
    bodyScrollLockCount += 1;
    let savedScrollY: number | null = null;
    if (bodyScrollLockCount === 1) {
      savedScrollY = window.scrollY;
      document.body.style.position = 'fixed';
      document.body.style.top = `-${savedScrollY}px`;
      document.body.style.left = '0';
      document.body.style.right = '0';
      document.body.style.width = '100%';
      document.body.style.overflow = 'hidden';
    }

    // iOS иногда всё равно прокручивает сам документ, чтобы «показать»
    // сфокусированное поле — с фиксированным body это лишнее и создаёт
    // рассинхрон, откатываем на месте.
    const handleWindowScroll = () => {
      if (window.scrollY) window.scrollTo(0, 0);
    };
    window.addEventListener('scroll', handleWindowScroll, { passive: true });

    return () => {
      bodyScrollLockCount = Math.max(bodyScrollLockCount - 1, 0);
      window.removeEventListener('scroll', handleWindowScroll);
      if (bodyScrollLockCount === 0) {
        document.body.style.position = '';
        document.body.style.top = '';
        document.body.style.left = '';
        document.body.style.right = '';
        document.body.style.width = '';
        document.body.style.overflow = '';
        if (savedScrollY !== null) window.scrollTo(0, savedScrollY);
      }
    };
  }, [open]);

  // Страховка для внешних закрытий (родитель сам флипает open): убираем
  // клавиатуру, если внутренние пути (requestClose) не отработали.
  // Только на переходе open→closed: на маунте закрытой шторки (например,
  // stacked-календарь при открытом родителе) клавиатуру трогать НЕЛЬЗЯ —
  // иначе hideKeyboard закроет её у соседней открытой шторки.
  const wasOpenRef = useRef(open);
  useEffect(() => {
    if (!open && wasOpenRef.current) dismissKeyboard();
    wasOpenRef.current = open;
  }, [open]);

  // Портал рисуется только ПОСЛЕ монтирования. На сервере document.body
  // нет, поэтому серверный HTML не содержит бэкдропа шторки, а клиентский
  // первый рендер содержит. React считает это расхождением и роняет
  // гидратацию (#418): дерево перерисовывается на клиенте, роутер теряет
  // состояние — приложение падало с «Application error» при повторном входе
  // на доску. Монтирование откладывает портал на один тик, и первый рендер
  // клиента совпадает с серверным.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  // Ленивое монтирование: шторка, которую ещё ни разу не открывали, не
  // создаёт портал в body. На FlowBoard постоянно висело больше десятка
  // закрытых шторок с полным DOM (бэкдропы, панели, контент) — каждый
  // ре-рендер страницы и каждый кадр клавиатуры пересчитывали их стили.
  // После первого открытия шторка остаётся смонтированной (keepMounted),
  // чтобы сохранять состояние и анимацию закрытия.
  const everOpenedRef = useRef(open);
  const [hasOpened, setHasOpened] = useState(open);
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (!open) {
      setShown(false);
      return;
    }
    if (!everOpenedRef.current) {
      // Первый кадр — закрытая позиция, следующий — открытая: иначе CSS
      // transition не сработает и шторка появится без анимации.
      everOpenedRef.current = true;
      setHasOpened(true);
      const id = requestAnimationFrame(() => setShown(true));
      return () => cancelAnimationFrame(id);
    }
    setShown(true);
  }, [open]);

  if (!mounted) return null;

  // Ещё ни разу не открывали — портала нет вовсе.
  if (!open && !hasOpened) return null;

  // При keepMounted=false полностью размонтируем, когда закрыто
  if (!open && !keepMounted) return null;

  const visuallyOpen = open && shown;

  return createPortal(
    <div
      className={`fixed inset-0 flex items-end transition-opacity duration-300 ${
        visuallyOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
      }`}
      style={{
        // 60 > BottomMenu (z-50): любая открытая шторка обязана перекрывать меню.
        // Иначе на Android WebView меню «всплывает» над клавиатурой (resize-режим
        // сжимает layout viewport, fixed bottom-0 прилипает к её верхнему краю)
        // и висит поверх backdrop/панели шторки.
        zIndex: stacked ? 9999 : 60,
        // Высота шторки учитывает клавиатуру через --sheet-viewport-height
        // (см. useEffect выше): клавиатура сжимает живой viewportHeight →
        // max-height панели сразу становится итоговым, без ride-канала и
        // без покадровых transform-обновлений.
      }}
      aria-hidden={!visuallyOpen}
    >
                        {/* Backdrop (Frosted Glass) */}
      {/*
        Плавный fade blur — backdrop-filter анимируется через CSS keyframes
        (backdrop-fade-in: 0px → 12px за 300ms ease-out), синхронно с opacity
        контейнера. Это устраняет проблему, когда blur "встает" резко после
        закрытия анимации скольжения панели.
      */}
      <div
        className={
          'absolute inset-0 ' +
          'bg-black/40 ' +
          'saturate-150 ' +
          'supports-[backdrop-filter]:bg-black/30 ' +
          'motion-safe:animate-backdrop-fade-in will-change-[backdrop-filter]'
        }
        onClick={preventSwipe ? undefined : requestClose}
        aria-hidden="true"
      />

      {/* Sheet panel */}
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal={visuallyOpen}
        tabIndex={-1}
        className={`relative w-full overflow-y-auto overscroll-contain ${
          isDragging ? '' : 'transition-transform duration-300'
        }`}
      style={
        {
            // Добавляем position: relative только если есть overlay,
            // чтобы не влиять на другие компоненты, использующие BottomSheet без overlay.
            position: overlay ? 'relative' : undefined,
            zIndex: stacked ? 10000 : 10,
            backgroundColor: 'var(--color-surface)',
            // Потолок высоты шторки: живая высота видимой области
            // (--sheet-viewport-height = tg.viewportHeight, уже с учётом
            // клавиатуры — вычитать высоту клавиатуры отдельно не нужно)
            // минус резерв сверху 142px, чтобы верх шторки никогда не
            // пересекал шапку Telegram даже при открытой клавиатуре
            // (без него при сжатии viewportHeight верх улетает под шапку);
            // content-safe-top участвует через max() на случай, когда он
            // больше. min(85vh, …) нужен на iOS: там vh считается от
            // layout-viewport и не сжимается вместе с клавиатурой — живая
            // переменная снимает это в обе стороны.
            // --sheet-max-h — тот же потолок, опубликованный для контента
            // (см. SHEET_CONTENT_MAX_HEIGHT): вложенные зоны считают от него
            // свою высоту/потолок, не дублируя формулу и не отставая от
            // клавиатуры (высота обновляется мгновенно по viewportChanged).
            '--sheet-max-h': 'min(85vh, calc(var(--sheet-viewport-height, 100vh) - max(142px, var(--tg-content-safe-top, 0px))))',
            maxHeight: 'var(--sheet-max-h)',
            clipPath: 'polygon(16px 0, calc(100% - 16px) 0, 100% 16px, 100% 100%, 0 100%, 0 16px)',
            willChange: 'transform',
            // Композитный контекст уровня панели: анимации (drag + клавиатура)
            // не промотируются под соседние слои WebView (стабильные 60fps).
            isolation: 'isolate',
            // Нативный инерционный скролл контента внутри шторки, в т.ч.
            // при открытой клавиатуре (legacy iOS WebKit).
            WebkitOverflowScrolling: 'touch',
            // Высота БЕЗ transition (меняется мгновенно по viewportChanged,
            // см. комментарий у useEffect с --sheet-viewport-height).
            // Анимируется только transform (open/close/drag) — ride-канала
            // больше нет: max-height уже учитывает клавиатуру.
            transform: 'translateY(var(--sheet-y, 0px))',
            transitionProperty: 'transform',
            transitionDuration: isDragging ? '0ms' : '300ms',
            transitionTimingFunction: SETTLE_EASING,
            // Resting position driven by React state (low frequency)
            '--sheet-y': visuallyOpen ? '0px' : '100%',
            // Вертикальный пан отдан браузеру нативно (без JS-гонки с WebKit);
            // drag-to-close работает только в handle-зоне (у неё touch-action: none).
            touchAction: 'pan-y',
          } as React.CSSProperties
        }
      >
        {/* Drag handle — липкий непрозрачный chrome панели.
            Скроллится панель, поэтому полоска ручки закреплена сверху: при
            скролле контент уходит ПОД неё, а не просвечивает над sticky-шапкой
            контента (шапки липнут на `top: SHEET_CHROME_HEIGHT_PX`). */}
        <div
          className="sticky top-0 z-20 flex justify-center bg-[var(--color-surface)] pb-2 pt-2"
          style={{ touchAction: 'none' }}
        >
          <div className="w-10 h-1 rounded-full bg-text-muted/40" />
        </div>

        {/* Children (content) */}
        {children}

        {/* Overlay — центрируется относительно панели, если передан */}
        {overlay && (
          <div
            className="absolute inset-0 flex items-center justify-center rounded-2xl bg-[var(--color-bg-surface)]/40 backdrop-blur-sm"
            style={{ zIndex: 10001 }} // выше панели (у панели z-index 10 или 10000)
          >
            {overlay}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
