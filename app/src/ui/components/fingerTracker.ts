import { PanResponder, type NativeTouchEvent } from 'react-native';

export type DragHandle = { cancel: () => void };

type Handlers = {
  /** Finger position from the center of the well, in dp; the first call is the touch itself. */
  onDrag: (dx: number, dy: number) => void;
  onEnd?: () => void;
};

/** Follows the one finger that lands inside a circular well, ignoring every other finger. */
export function trackFinger(size: number, { onDrag, onEnd }: Handlers) {
  let start: NativeTouchEvent | undefined;
  let startX = 0;
  let startY = 0;

  const release = () => { start = undefined; };
  const end = () => {
    release();
    onEnd?.();
  };

  const responder = PanResponder.create({
    // The view is square. Its corners must stay dead: one of them is next to STOP, and a near miss
    // there would otherwise drive at full speed.
    onStartShouldSetPanResponder: ({ nativeEvent }) => {
      const { locationX, locationY } = nativeEvent.changedTouches[0] ?? nativeEvent;
      return Math.hypot(locationX - size / 2, locationY - size / 2) <= size / 2;
    },
    onMoveShouldSetPanResponder: () => false,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: ({ nativeEvent }) => {
      start = nativeEvent.changedTouches[0] ?? nativeEvent;
      startX = start.locationX - size / 2;
      startY = start.locationY - size / 2;
      onDrag(startX, startY);
    },
    // Not gestureState: it averages every finger on the screen.
    onPanResponderMove: ({ nativeEvent }) => {
      const origin = start;
      const touch = origin && nativeEvent.touches.find(({ identifier }) => identifier === origin.identifier);
      if (origin && touch) onDrag(startX + touch.pageX - origin.pageX, startY + touch.pageY - origin.pageY);
    },
    onPanResponderEnd: ({ nativeEvent }) => {
      if (nativeEvent.changedTouches.some(({ identifier }) => identifier === start?.identifier)) end();
    },
    onPanResponderRelease: () => { if (start) end(); },
    onPanResponderTerminate: end,
  });

  return { release, panHandlers: responder.panHandlers };
}
