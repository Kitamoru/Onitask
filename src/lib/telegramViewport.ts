/**
 * Лёгкий внешний стор геометрии Telegram-вьюпорта.
 *
 * ЗАЧЕМ ОТДЕЛЬНО ОТ AUTH-КОНТЕКСТА. Раньше viewportHeight/viewportStableHeight
 * лежали в состоянии useTelegramAuth. Любое открытие/закрытие клавиатуры
 * (стабильное событие viewportChanged) меняло value контекста → ре-рендер
 * TelegramAuthProvider → ре-рендер DataProvider (он потребитель auth) → новый
 * объект DataContext.value → ре-рендер всей FlowBoard и всех её шторок. На
 * «Столе» дерево легче, поэтому лаг был виден только на доске.
 *
 * Теперь геометрию читают только те, кому она действительно нужна (AiTaskCreator,
 * BottomSheet), через useSyncExternalStore. Auth-контекст про клавиатуру не знает.
 *
 * fullHeight — максимальная высота вьюпорта, виденная в текущей ориентации
 * (до открытия клавиатуры). Она нужна шторке, которая открывается в момент
 * закрытия клавиатуры: стартовать надо сразу с итоговой высоты, иначе панель
 * открывается «в два движения» (сначала с сжатым max-height, потом дорастает).
 */

export interface TelegramViewportSnapshot {
  viewportHeight: number;
  viewportStableHeight: number;
}

export interface TelegramViewportInput {
  viewportHeight?: number | null;
  viewportStableHeight?: number | null;
  width?: number | null;
}

function positive(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

interface InternalState {
  viewportHeight: number;
  viewportStableHeight: number;
  /** Максимум высоты для текущей ширины (ориентации). */
  fullHeight: number;
  width: number;
}

let internal: InternalState = {
  viewportHeight: 0,
  viewportStableHeight: 0,
  fullHeight: 0,
  width: 0,
};

let snapshot: TelegramViewportSnapshot = {
  viewportHeight: 0,
  viewportStableHeight: 0,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeTelegramViewport(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTelegramViewportSnapshot(): TelegramViewportSnapshot {
  return snapshot;
}

/** Максимальная высота вьюпорта без клавиатуры для текущей ориентации. */
export function getFullViewportHeight(): number {
  return internal.fullHeight;
}

export function updateTelegramViewport(input: TelegramViewportInput): void {
  const viewportHeight = positive(input.viewportHeight);
  const viewportStableHeight = positive(input.viewportStableHeight);
  const width = positive(input.width);

  // Смена ширины = поворот экрана: прежний максимум высоты больше не валиден.
  const widthChanged = width > 0 && internal.width > 0 && width !== internal.width;
  const currentMax = Math.max(viewportHeight, viewportStableHeight);
  let fullHeight = internal.fullHeight;
  if (fullHeight === 0 || widthChanged) {
    fullHeight = currentMax || fullHeight;
  } else if (currentMax > fullHeight) {
    fullHeight = currentMax;
  }

  internal = {
    viewportHeight,
    viewportStableHeight,
    fullHeight,
    width: width || internal.width,
  };

  if (
    snapshot.viewportHeight !== viewportHeight ||
    snapshot.viewportStableHeight !== viewportStableHeight
  ) {
    snapshot = { viewportHeight, viewportStableHeight };
    emit();
  }
}

/** Только для тестов: сброс состояния между сценариями. */
export function __resetTelegramViewport(): void {
  internal = { viewportHeight: 0, viewportStableHeight: 0, fullHeight: 0, width: 0 };
  snapshot = { viewportHeight: 0, viewportStableHeight: 0 };
  listeners.clear();
}
