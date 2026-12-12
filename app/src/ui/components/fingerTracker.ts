import type { GestureTouchEvent, PanGestureConfig } from 'react-native-gesture-handler';

export type DragHandle = { cancel: () => void };

type Handlers = {
  /** Finger position from the center of the well, in dp; the first call is the touch itself. */
  onDrag: (dx: number, dy: number) => void;
  onEnd?: () => void;
};

/**
 * For a gesture that only reports its touches. It runs on the JS thread and never activates, so it
 * never cancels another finger's touch. React Native on Android sends every finger to the view the
 * first one touched, so whatever must work beside another finger needs a gesture of its own.
 */
export const touchesOnly = {
  disableReanimated: true, cancelsJSResponder: false, manualActivation: true,
} satisfies PanGestureConfig;

/**
 * Follows the one finger that lands inside a circular well, ignoring every other finger. `size` is
 * read at every touch, so the well can change size without a new gesture (a new one would end the drag).
 */
export function trackFinger(size: () => number, { onDrag, onEnd }: Handlers) {
  let finger: number | undefined;

  const release = () => { finger = undefined; };
  const end = () => {
    if (finger === undefined) return;
    release();
    onEnd?.();
  };
  const endIfLifted = ({ changedTouches }: GestureTouchEvent) => {
    if (changedTouches.some(({ id }) => id === finger)) end();
  };

  const gesture: PanGestureConfig = {
    ...touchesOnly,
    onTouchesDown: ({ changedTouches }) => {
      const touch = changedTouches[0];
      if (!touch || finger !== undefined) return;
      const half = size() / 2;
      const x = touch.x - half;
      const y = touch.y - half;
      // The view is square. Its corners must stay dead: one of them is next to STOP, and a near
      // miss there would otherwise drive at full speed.
      if (Math.hypot(x, y) > half) return;
      finger = touch.id;
      onDrag(x, y);
    },
    onTouchesMove: ({ changedTouches }) => {
      const touch = changedTouches.find(({ id }) => id === finger);
      if (touch) onDrag(touch.x - size() / 2, touch.y - size() / 2);
    },
    onTouchesUp: endIfLifted,
    onTouchesCancel: endIfLifted,
    onFinalize: end, // every finger is up, or Android took the touch away
  };

  return { release, gesture };
}
