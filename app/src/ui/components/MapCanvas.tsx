import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { Easing, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { Canvas, Fill, Group, useCanvasSize, type Transforms3d } from 'react-native-skia';
import { wrapRad } from '../../shared';
import { useMapCamera, type FitInsets } from '../hooks/useMapCamera';
import { useMapChunks } from '../hooks/useMapChunks';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors } from '../theme';
import {
  Bumps, Chunk, Frontiers, Grid, Halo, Home, Hypotheses, Particles, Predicted, Robot, Route, Target, Trail, type DrawnPose,
} from './mapScene';

const POSE_GLIDE = { duration: 250, easing: Easing.linear }; // one snapshot interval

export type MapLayers = Readonly<Record<'grid' | 'path' | 'bumps' | 'frontiers' | 'particles' | 'hypotheses', boolean>>;
export type MapHandle = { fit: () => void };

type Props = {
  layers: MapLayers;
  /** Keeps the robot in the center. */
  following: boolean;
  /** Must be stable. The user moved the map by hand, which ends following. */
  onPan: () => void;
  /** Both must be stable. A spot in the room, in meters from home. */
  onTap: (x: number, y: number) => void;
  onLongPress: (x: number, y: number) => void;
  /** A spot to mark while asking whether to go there. */
  asking: readonly [x: number, y: number] | null;
  /** Room the overlays take at each edge, kept clear by Fit. Must be stable. */
  fitInsets?: FitInsets;
  ref?: Ref<MapHandle>;
};

/** The live map: drag to pan, pinch to zoom, tap or hold a spot. */
export function MapCanvas({ layers, following, onPan, onTap, onLongPress, asking, fitInsets, ref }: Props) {
  const { size, onLayout } = useCanvasSize();
  const robot = useDrawnPose();
  const { transform, meter, gesture, fit } = useMapCamera({ ...size, robot, following, onPan, onTap, onLongPress, fitInsets });
  useImperativeHandle(ref, () => ({ fit }), [fit]);

  return (
    <GestureDetector gesture={gesture}>
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel="Map of the room"
        style={styles.map}
        onLayout={onLayout}
      >
        <Scene layers={layers} asking={asking} transform={transform} meter={meter} robot={robot} />
      </View>
    </GestureDetector>
  );
}

function useDrawnPose(): DrawnPose {
  const { pose, mapSpread } = useRuntime().getSnapshot();
  const x = useSharedValue(pose?.x ?? 0);
  const y = useSharedValue(pose?.y ?? 0);
  const theta = useSharedValue(pose?.theta ?? Math.PI / 2);
  const spread = useSharedValue(mapSpread?.posM ?? 0);
  return useRef({ x, y, theta, spread }).current;
}

function useGlide({ x, y, theta, spread }: DrawnPose) {
  const spreadM = useRuntimeSnapshot(snapshot => snapshot.mapSpread?.posM ?? 0);
  const pose = useRuntimeSnapshot(snapshot => snapshot.pose);
  const facing = useRef(pose?.theta ?? Math.PI / 2);

  useEffect(() => {
    if (!pose) return;
    facing.current += wrapRad(pose.theta - facing.current); // turns the short way around
    x.value = withTiming(pose.x, POSE_GLIDE);
    y.value = withTiming(pose.y, POSE_GLIDE);
    theta.value = withTiming(facing.current, POSE_GLIDE);
  }, [pose, x, y, theta]);

  useEffect(() => { spread.value = withTiming(spreadM, POSE_GLIDE); }, [spreadM, spread]);
}

type SceneProps = {
  layers: MapLayers;
  asking: Props['asking'];
  transform: SharedValue<Transforms3d>;
  meter: SharedValue<number>;
  robot: DrawnPose;
};

/** The only part of the map that renders at the pace of the robot's readings. */
function Scene({ layers, asking, transform, meter, robot }: SceneProps) {
  useGlide(robot);
  const { side, chunks } = useMapChunks();
  const path = useRuntimeSnapshot(snapshot => snapshot.mapPath);
  const bumps = useRuntimeSnapshot(snapshot => snapshot.mapCollisions);
  const particles = useRuntimeSnapshot(snapshot => (layers.particles ? snapshot.mapParticles : null));
  const frontiers = useRuntimeSnapshot(snapshot => snapshot.frontiers);
  const route = useRuntimeSnapshot(snapshot => snapshot.plannedRoute);
  const goingTo = useRuntimeSnapshot(snapshot => snapshot.goToTarget);
  const phase10Target = useRuntimeSnapshot(snapshot => (snapshot.mode !== 'manual' ? snapshot.phase10?.nextTarget ?? null : null));
  const target = asking ?? goingTo ?? phase10Target;
  const lost = useRuntimeSnapshot(snapshot => snapshot.slamLost);
  const predicted = useRuntimeSnapshot(snapshot => snapshot.predicted);
  const guesses = useRuntimeSnapshot(snapshot => (layers.hypotheses ? snapshot.phase10?.hypothesisGeometry ?? null : null));

  return (
    <Canvas style={StyleSheet.absoluteFill} android={{ opaque: true }}>
      <Fill color={colors.mapUnknown} />
      <Group transform={transform}>
        {Array.from(chunks.values(), chunk => <Chunk key={chunk.key} chunk={chunk} side={side} />)}
        {/* Over the chunks, which are opaque and would hide it wherever there is a map. */}
        {layers.grid && <Grid meter={meter} />}
        {predicted && <Predicted walls={predicted} meter={meter} />}
        {guesses && <Hypotheses geometry={guesses} meter={meter} />}
        {layers.frontiers && <Frontiers points={frontiers} meter={meter} />}
        {layers.path && <Trail points={path} meter={meter} />}
        {route.length > 1 && <Route points={route} meter={meter} />}
        {layers.bumps && <Bumps bumps={bumps} meter={meter} />}
        <Home meter={meter} />
        {target && <Target at={target} meter={meter} asking={asking !== null} />}
        {particles && <Particles particles={particles} meter={meter} />}
        <Halo pose={robot} meter={meter} lost={lost} />
        <Robot pose={robot} meter={meter} />
      </Group>
    </Canvas>
  );
}

const styles = StyleSheet.create({
  map: { flex: 1, backgroundColor: colors.mapUnknown },
});
