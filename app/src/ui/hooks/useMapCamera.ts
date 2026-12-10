import { useCallback, useEffect, useMemo, useRef } from 'react';
import { usePanGesture, usePinchGesture, useSimultaneousGestures } from 'react-native-gesture-handler';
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
const MOVE = { duration: 250 };

type Options = {
  width: number;
  height: number;
  robot: DrawnPose;
  following: boolean;
  /** Must be stable. The user moved the map by hand. */
  onPan: () => void;
};

/** Where the map is seen from. Everything that moves with a finger or the robot stays on the UI thread. */
export function useMapCamera({ width, height, robot, following, onPan }: Options) {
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
    return {
      x: (left + right) / 2,
      y: (bottom + top) / 2,
      meter: Math.max(MIN_METER, Math.min(
        CLOSEST_FIT, (width - 2 * FIT_EDGE_DP) / (right - left), (height - 2 * FIT_EDGE_DP) / (top - bottom),
      )),
    };
  }, [runtime, width, height]);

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

  return { transform, meter, gesture: useSimultaneousGestures(pan, pinch), fit };
}
