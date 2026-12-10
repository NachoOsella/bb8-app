import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { Easing, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { Canvas, Fill, Group, useCanvasSize, type Transforms3d } from 'react-native-skia';
import { wrapRad } from '../../shared';
import { MAP_UNKNOWN } from '../../shared/mapPalette';
import { useMapCamera } from '../hooks/useMapCamera';
import { useMapChunks } from '../hooks/useMapChunks';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { Bumps, Chunk, Grid, Halo, Home, Particles, Robot, Trail, type DrawnPose } from './mapScene';

const POSE_GLIDE = { duration: 250, easing: Easing.linear }; // one snapshot interval

export type MapLayers = Readonly<{ grid: boolean; path: boolean; bumps: boolean; particles: boolean }>;
export type MapHandle = { fit: () => void };

type Props = {
  layers: MapLayers;
  /** Keeps the robot in the center. */
  following: boolean;
  /** Must be stable. The user moved the map by hand, which ends following. */
  onPan: () => void;
  ref?: Ref<MapHandle>;
};

/** The live map: drag to pan, pinch to zoom. */
export function MapCanvas({ layers, following, onPan, ref }: Props) {
  const { size, onLayout } = useCanvasSize();
  const robot = useDrawnPose();
  const { transform, meter, gesture, fit } = useMapCamera({ ...size, robot, following, onPan });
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
        <Scene layers={layers} transform={transform} meter={meter} robot={robot} />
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
  transform: SharedValue<Transforms3d>;
  meter: SharedValue<number>;
  robot: DrawnPose;
};

/** The only part of the map that renders at the pace of the robot's readings. */
function Scene({ layers, transform, meter, robot }: SceneProps) {
  useGlide(robot);
  const { side, chunks } = useMapChunks();
  const path = useRuntimeSnapshot(snapshot => snapshot.mapPath);
  const bumps = useRuntimeSnapshot(snapshot => snapshot.mapCollisions);
  const particles = useRuntimeSnapshot(snapshot => (layers.particles ? snapshot.mapParticles : null));
  const lost = useRuntimeSnapshot(snapshot => snapshot.slamLost);

  return (
    <Canvas style={StyleSheet.absoluteFill} android={{ opaque: true }}>
      <Fill color={MAP_UNKNOWN} />
      <Group transform={transform}>
        {Array.from(chunks.values(), chunk => <Chunk key={chunk.key} chunk={chunk} side={side} />)}
        {/* Over the chunks, which are opaque and would hide it wherever there is a map. */}
        {layers.grid && <Grid meter={meter} />}
        {layers.path && <Trail points={path} meter={meter} />}
        {layers.bumps && <Bumps bumps={bumps} meter={meter} />}
        <Home meter={meter} />
        {particles && <Particles particles={particles} meter={meter} />}
        <Halo pose={robot} meter={meter} lost={lost} />
        <Robot pose={robot} meter={meter} />
      </Group>
    </Canvas>
  );
}

const styles = StyleSheet.create({
  map: { flex: 1, backgroundColor: MAP_UNKNOWN },
});
