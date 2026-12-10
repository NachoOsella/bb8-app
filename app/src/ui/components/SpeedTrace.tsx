import { useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Canvas, DashPathEffect, LinearGradient, Path, useCanvasSize, vec } from 'react-native-skia';
import { measure, MODES } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, fonts } from '../theme';
import { Label, Reading } from './Type';

const POINTS = 60; // 15 seconds of readings
const TOP = 10; // room for the pins' heads
const MIN_SPEED_M = 0.5; // full height, unless BB-8 goes faster
const MIN_SHAKE_G = 1;

export type Trace = readonly Point[];
type Point = { speed: number; shake: number; bumped: boolean };

/** The last seconds of BB-8's speed and shaking, with a pin at each bump. `kept` carries them over while something covers it. */
export function SpeedTrace({ kept, compact }: { kept: RefObject<Trace>; compact: boolean }) {
  return (
    <View style={styles.panel}>
      <Readings />
      {!compact && <Chart kept={kept} />}
    </View>
  );
}

function Chart({ kept }: { kept: RefObject<Trace> }) {
  const points = useTrace(kept);
  const { size: { width, height }, onLayout } = useCanvasSize();

  const drawn = useMemo(() => {
    const x = (index: number) => width * (index + POINTS - points.length) / (POINTS - 1);
    const area = (of: (point: Point) => number, floor: number) => {
      const full = Math.max(floor, ...points.map(of));
      const line = points.map((point, i) => `L${x(i).toFixed(1)} ${(height - (height - TOP) * of(point) / full).toFixed(1)}`).join('');
      return points.length > 1 ? `M${x(0).toFixed(1)} ${height}${line}L${width} ${height}Z` : '';
    };
    const bumps = points.flatMap(({ bumped }, i) => (bumped ? [x(i).toFixed(1)] : []));
    return {
      speed: area(point => point.speed, MIN_SPEED_M),
      shake: area(point => point.shake, MIN_SHAKE_G),
      pins: bumps.map(at => `M${at} 5V${height}`).join(''),
      heads: bumps.map(at => `M${Number(at) - 3} 1h6v6h-6Z`).join(''),
      base: `M0 ${height - 0.5}H${width}`,
      grid: [1 / 3, 2 / 3].map(share => `M0 ${TOP + (height - TOP) * share}H${width}`).join(''),
    };
  }, [points, width, height]);

  return (
    <View style={styles.row}>
      <View
        accessible accessibilityRole="image" accessibilityLabel="Speed over the last 15 seconds"
        style={styles.chart} onLayout={onLayout}
      >
        <Canvas style={StyleSheet.absoluteFill}>
          <Path path={drawn.grid} style="stroke" strokeWidth={1} color={colors.lineDim}><DashPathEffect intervals={[1, 5]} /></Path>
          <Path path={drawn.shake} color={colors.coralDeep} />
          <Path path={drawn.speed}>
            <LinearGradient start={vec(0, TOP)} end={vec(0, height)} colors={[colors.coral, `${colors.coral}59`]} />
          </Path>
          <Path path={drawn.base} style="stroke" strokeWidth={1} color={colors.line} />
          <Path path={drawn.pins} style="stroke" strokeWidth={1} color={colors.white} />
          <Path path={drawn.heads} color={colors.white} />
        </Canvas>
      </View>
      <ModeTab />
    </View>
  );
}

function useTrace(kept: RefObject<Trace>): Trace {
  const runtime = useRuntime();
  const [points, setPoints] = useState(kept.current);

  useEffect(() => {
    let { latestSample: last, collisionCount: bumps } = runtime.getSnapshot();
    return runtime.subscribe(() => {
      const { latestSample, collisionCount } = runtime.getSnapshot();
      if (!latestSample || latestSample === last) return;
      const point = {
        speed: Math.hypot(latestSample.vx ?? 0, latestSample.vy ?? 0) / 1000,
        shake: Math.hypot(latestSample.ax ?? 0, latestSample.ay ?? 0),
        bumped: collisionCount > bumps,
      };
      last = latestSample;
      bumps = collisionCount;
      kept.current = [...kept.current.slice(1 - POINTS), point];
      setPoints(kept.current);
    });
  }, [runtime, kept]);

  return points;
}

function Readings() {
  const speed = useRuntimeSnapshot(({ latestSample }) =>
    measure(latestSample && Math.hypot(latestSample.vx ?? 0, latestSample.vy ?? 0) / 1000, 2));
  const heading = useRuntimeSnapshot(snapshot => snapshot.headingDeg);
  const bumps = useRuntimeSnapshot(snapshot => snapshot.collisionCount);
  return (
    <View style={styles.readings}>
      <Measured name="Speed" unit="m/s">{speed}</Measured>
      <Measured name="Heading" unit="°">{heading}</Measured>
      <Measured name="Bumps">{bumps}</Measured>
    </View>
  );
}

function Measured({ name, unit, children }: { name: string; unit?: string; children: ReactNode }) {
  return (
    <View accessible accessibilityLabel={`${name} ${String(children)} ${unit ?? ''}`} style={styles.measured}>
      <Label>{name}</Label>
      <Reading style={styles.value}>
        {children}
        {unit && <Text style={styles.unit}>{unit === '°' ? unit : ` ${unit}`}</Text>}
      </Reading>
    </View>
  );
}

/** Who is driving. */
function ModeTab() {
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  const own = mode === 'manual' ? null : MODES[mode];
  return (
    <View accessible accessibilityLabel={own?.label ?? 'Manual driving'} style={[styles.tab, own && styles.tabLit]}>
      <View style={styles.tabText}>
        <Label maxFontSizeMultiplier={1} color={own ? colors.inkOnCream : colors.white}>
          {own?.tab ?? 'Manual'}
        </Label>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { flexGrow: 1, paddingHorizontal: EDGE, paddingVertical: 10, gap: 8 },
  readings: { flexDirection: 'row', gap: 12 },
  measured: { flex: 1 },
  value: { fontSize: 26, lineHeight: 31 },
  unit: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14 },
  row: { flexGrow: 1, minHeight: 56, flexDirection: 'row', gap: 12 },
  chart: { flex: 1 },
  tab: { width: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.line },
  tabLit: { backgroundColor: colors.cream },
  tabText: { width: 70, alignItems: 'center', transform: [{ rotate: '-90deg' }] },
});
