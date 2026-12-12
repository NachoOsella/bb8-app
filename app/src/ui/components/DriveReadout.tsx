import { StyleSheet, View } from 'react-native';
import { measure } from '../format';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { space } from '../theme';
import { Caption, Display, Label, Reading } from './Type';

/** How much of the readout fits: both values with their names, the values alone, or nothing. */
export type ReadoutFit = 'full' | 'values' | 'none';

/** The heights each fit needs, in dp, at font scale 1. */
export const READOUT_HEIGHT = { full: 66, values: 32 } as const;

/**
 * Drive's two readings: speed, the main one, and how far this drive has gone. Values first, their
 * names under them. A leaf of its own, so the samples re-render nothing else.
 */
export function DriveReadout({ fit }: { fit: ReadoutFit }) {
  const speed = useRuntimeSnapshot(({ latestSample }) =>
    measure(latestSample && Math.hypot(latestSample.vx ?? 0, latestSample.vy ?? 0) / 1000, 2));
  const distance = useRuntimeSnapshot(({ liveStats }) => measure(liveStats?.distanceM ?? 0, 1));
  if (fit === 'none') return null;
  const Main = fit === 'full' ? Display : Reading;

  return (
    <View style={styles.row}>
      <View accessible accessibilityLabel={`Speed ${speed} meters per second`} style={styles.speed}>
        <Main>{speed}<Caption> m/s</Caption></Main>
        {fit === 'full' && <Label>Speed</Label>}
      </View>
      <View accessible accessibilityLabel={`This drive ${distance} meters`} style={styles.distance}>
        <Reading>{distance}<Caption> m</Caption></Reading>
        {fit === 'full' && <Label>This drive</Label>}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-end', gap: space.md },
  speed: { flex: 3, gap: space.xs },
  distance: { flex: 2, gap: space.xs },
});
