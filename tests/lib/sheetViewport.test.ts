import { describe, expect, it } from 'vitest';
import {
  initialSheetHeight,
  isKeyboardLikelyOpen,
  nextSheetHeight,
  type ViewportMetrics,
} from '../../src/lib/sheetViewport';

function metrics(over: Partial<ViewportMetrics> = {}): ViewportMetrics {
  return {
    viewportHeight: 800,
    viewportStableHeight: 800,
    fullHeight: 800,
    innerHeight: 800,
    ...over,
  };
}

describe('sheetViewport', () => {
  it('клавиатура определяется по разнице с полной высотой или stable-высотой', () => {
    expect(isKeyboardLikelyOpen(metrics({ viewportHeight: 800 }))).toBe(false);
    expect(isKeyboardLikelyOpen(metrics({ fullHeight: 800, viewportHeight: 480 }))).toBe(true);
    expect(
      isKeyboardLikelyOpen(
        metrics({ fullHeight: 800, viewportStableHeight: 800, viewportHeight: 480 }),
      ),
    ).toBe(true);
    expect(isKeyboardLikelyOpen(metrics({ fullHeight: 800, viewportHeight: 720 }))).toBe(false);
  });

  it('без клавиатуры шторка стартует с текущей высоты вьюпорта', () => {
    const plan = initialSheetHeight(metrics());
    expect(plan).toEqual({ height: 800, waitingForKeyboardClose: false });
  });

  it('если клавиатура открыта при открытии, шторка сразу берёт полную высоту', () => {
    const plan = initialSheetHeight(
      metrics({ viewportHeight: 480, viewportStableHeight: 480, fullHeight: 800 }),
    );
    expect(plan).toEqual({ height: 800, waitingForKeyboardClose: true });
  });

  it('пока клавиатура закрывается, высота не меняется; после закрытия — фиксируется итоговая', () => {
    let plan = { height: 800, waitingForKeyboardClose: true };
    const whileClosing = nextSheetHeight(
      metrics({ viewportHeight: 600, viewportStableHeight: 600, fullHeight: 800 }),
      plan.waitingForKeyboardClose,
    );
    expect(whileClosing).toEqual({ height: 800, waitingForKeyboardClose: true });

    const closed = nextSheetHeight(
      metrics({ viewportHeight: 800, viewportStableHeight: 800, fullHeight: 800 }),
      whileClosing.waitingForKeyboardClose,
    );
    expect(closed).toEqual({ height: 800, waitingForKeyboardClose: false });
    plan = closed;
    expect(plan.waitingForKeyboardClose).toBe(false);
  });

  it('клавиатура, открытая уже внутри открытой шторки, сжимает шторку под неё', () => {
    const next = nextSheetHeight(
      metrics({ viewportHeight: 480, viewportStableHeight: 480, fullHeight: 800 }),
      false,
    );
    expect(next).toEqual({ height: 480, waitingForKeyboardClose: false });
  });

  it('без Telegram использует innerHeight', () => {
    const plan = initialSheetHeight(
      metrics({
        viewportHeight: 0,
        viewportStableHeight: 0,
        fullHeight: 0,
        innerHeight: 700,
      }),
    );
    expect(plan).toEqual({ height: 700, waitingForKeyboardClose: false });
  });
});
