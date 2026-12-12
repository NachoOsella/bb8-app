import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  useCompetingGestures, useLongPressGesture, usePanGesture, usePinchGesture, useSimultaneousGestures, useTapGesture,
} from 'react-native-gesture-handler';
import { useDerivedValue, useSharedValue, withTiming } from 'react-native-reanimated';
import type { Transforms3d } from 'react-native-skia';
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { CHUNK_SIZE } from '../../runtime';
import type { DrawnPose } from '../components/mapScene';
import { useRuntime } from './useRuntime';

// dp per meter
const MIN_METER = 20;
const MAX_METER = 600;
const CLOSEST_FIT = 150;

const FIT_EDGE_DP = 32;
const PAN_SLOP_DP = 8;
const LONG_PRESS_MS = 500; // a tap is anything shorter
const MOVE = { duration: 250 };

type Options = {
  width: number;
  height: number;
  robot: DrawnPose;
  following: boolean;
  /** Must be stable. The user moved the map by hand. */
  onPan: () => void;
  /** Both must be stable. A spot in the room, in meters from home. */
  onTap: (x: number, y: number) => void;
  onLongPress: (x: number, y: number) => void;
  /** Room in dp to keep clear at each edge when fitting, overlays and margin included; it must be stable. */
  fitInsets?: FitInsets;
};

export type FitInsets = Readonly<{ top: number; right: number; bottom: number; left: number }>;
const NO_INSETS: FitInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/** Where the map is seen from. Everything that moves with a finger or the robot stays on the UI thread. */
export function useMapCamera({ width, height, robot, following, onPan, onTap, onLongPress, fitInsets = NO_INSETS }: Options) {
  const runtime = useRuntime();
  const meter = useSharedValue(100);
  // The point at the center of the view, in meters from home, or from the robot while following.
  const follow = useSharedValue(following);
  const x = useSharedValue(0);
  const y = useSharedValue(0);

  const measureFrom = useCallback((fromRobot: boolean) => {
    'worklet';
    if (follow.value === fromRobot) return;
    follow.value = fromRobot;
    x.value += fromRobot ? -robot.x.value : robot.x.value;
    y.value += fromRobot ? -robot.y.value : robot.y.value;
  }, [follow, x, y, robot]);

  const transform = useDerivedValue<Transforms3d>(() => [
    { translateX: width / 2 - (x.value + (follow.value ? robot.x.value : 0)) * meter.value },
    { translateY: height / 2 + (y.value + (follow.value ? robot.y.value : 0)) * meter.value },
    { scale: meter.value },
  ]);

  useEffect(() => {
    scheduleOnUI(() => {
      'worklet';
      if (follow.value === following) return;
      measureFrom(following);
      if (!following) return;
      x.value = withTiming(0, MOVE);
      y.value = withTiming(0, MOVE);
    });
  }, [following, follow, measureFrom, x, y]);

  /** The robot and every mapped chunk, as large as they fit. */
  const measureFit = useCallback(() => {
    const { pose } = runtime.getSnapshot();
    const map = runtime.getFullMapSnapshot();
    let left = pose?.x ?? 0;
    let bottom = pose?.y ?? 0;
    let right = left;
    let top = bottom;
    for (const { key } of map?.chunks ?? []) {
      const side = CHUNK_SIZE * (map?.res ?? 0);
      const [cx = 0, cy = 0] = key.split(',').map(Number);
      left = Math.min(left, cx * side);
      right = Math.max(right, (cx + 1) * side);
      bottom = Math.min(bottom, cy * side);
      top = Math.max(top, (cy + 1) * side);
    }
    const inset = fitInsets;
    const edge = inset === NO_INSETS ? FIT_EDGE_DP : 0; // given insets include their own margin
    const meter = Math.max(MIN_METER, Math.min(
      CLOSEST_FIT,
      (width - inset.left - inset.right - 2 * edge) / (right - left),
      (height - inset.top - inset.bottom - 2 * edge) / (top - bottom),
    ));
    // The middle of the room left by the overlays, not of the view, shows the map's middle.
    return {
      x: (left + right) / 2 - (inset.left - inset.right) / 2 / meter,
      y: (bottom + top) / 2 + (inset.top - inset.bottom) / 2 / meter,
      meter,
    };
  }, [runtime, width, height, fitInsets]);

  const fit = useCallback(() => {
    const view = measureFit();
    scheduleOnUI(() => {
      'worklet';
      measureFrom(false);
      x.value = withTiming(view.x, MOVE);
      y.value = withTiming(view.y, MOVE);
      meter.value = withTiming(view.meter, MOVE);
    });
  }, [measureFit, measureFrom, meter, x, y]);

  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !width || !height) return;
    opened.current = true;
    meter.value = measureFit().meter;
  }, [width, height, measureFit, meter]);

  const pan = usePanGesture(useMemo(() => ({
    maxPointers: 1,
    minDistance: PAN_SLOP_DP,
    cancelsJSResponder: false,
    onActivate: () => {
      'worklet';
      if (!follow.value) return;
      measureFrom(false);
      scheduleOnRN(onPan);
    },
    onUpdate: (event: { changeX: number; changeY: number }) => {
      'worklet';
      x.value -= event.changeX / meter.value;
      y.value += event.changeY / meter.value;
    },
  }), [follow, measureFrom, meter, onPan, x, y]));

  const focusX = useSharedValue(0);
  const focusY = useSharedValue(0);
  const pinch = usePinchGesture(useMemo(() => ({
    cancelsJSResponder: false,
    onActivate: (event: { focalX: number; focalY: number }) => {
      'worklet';
      focusX.value = event.focalX - width / 2;
      focusY.value = event.focalY - height / 2;
    },
    onUpdate: (event: { focalX: number; focalY: number; scaleChange: number; numberOfPointers: number }) => {
      'worklet';
      const fromX = focusX.value;
      const fromY = focusY.value;
      focusX.value = event.focalX - width / 2;
      focusY.value = event.focalY - height / 2;
      if (event.numberOfPointers < 2) return; // a lifted finger moves the focus, not the map
      const before = meter.value;
      const after = Math.max(MIN_METER, Math.min(MAX_METER, before * event.scaleChange));
      meter.value = after;
      if (follow.value) return; // zooms around the robot
      // The spot under the fingers stays under them.
      x.value += fromX / before - focusX.value / after;
      y.value -= fromY / before - focusY.value / after;
    },
  }), [focusX, focusY, follow, height, meter, width, x, y]));

  /** The spot under a finger: `transform` undone. Screen y grows down the view, world y up it. */
  const worldAt = useCallback((px: number, py: number): [x: number, y: number] => {
    'worklet';
    return [
      x.value + (follow.value ? robot.x.value : 0) + (px - width / 2) / meter.value,
      y.value + (follow.value ? robot.y.value : 0) - (py - height / 2) / meter.value,
    ];
  }, [follow, height, meter, robot, width, x, y]);

  // A tap sends BB-8 somewhere, so a pan too short to move the map, or two fingers, must not count.
  const severalFingers = useSharedValue(false);
  const tap = useTapGesture(useMemo(() => ({
    cancelsJSResponder: false,
    maxDistance: PAN_SLOP_DP,
    maxDuration: LONG_PRESS_MS,
    onTouchesDown: (event: { numberOfTouches: number }) => {
      'worklet';
      severalFingers.value = event.numberOfTouches > 1;
    },
    onActivate: (event: { x: number; y: number }) => {
      'worklet';
      if (!severalFingers.value) scheduleOnRN(onTap, ...worldAt(event.x, event.y));
    },
  }), [onTap, severalFingers, worldAt]));

  const longPress = useLongPressGesture(useMemo(() => ({
    cancelsJSResponder: false,
    maxDistance: PAN_SLOP_DP,
    minDuration: LONG_PRESS_MS,
    onActivate: (event: { x: number; y: number }) => {
      'worklet';
      scheduleOnRN(onLongPress, ...worldAt(event.x, event.y));
    },
  }), [onLongPress, worldAt]));

  // Whichever comes first, a tap, a long press, or moving the map, ends the others.
  const move = useSimultaneousGestures(pan, pinch);
  return { transform, meter, gesture: useCompetingGestures(move, longPress, tap), fit };
}
