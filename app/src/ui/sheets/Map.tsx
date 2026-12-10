import { useCallback, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { norm360, thetaRadToHeading } from '../../shared';
import { TapKey } from '../components/Key';
import { MapCanvas, type MapHandle, type MapLayers } from '../components/MapCanvas';
import { MapNotice, Notice } from '../components/MapNotice';
import { measure } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { useTap } from '../hooks/useTap';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';

const LAYERS = [['grid', 'Grid'], ['path', 'Path'], ['bumps', 'Bumps'], ['particles', 'Cloud']] as const;

/** Where BB-8 is, in meters, led by how sure the map is when the mapper scores that. Heading is clockwise from the way it faced at home, as on the aim dial. */
export function MapSubtitle() {
  const lost = useRuntimeSnapshot(snapshot => snapshot.slamLost);
  const confidence = useRuntimeSnapshot(({ mapConfidence }) => measure(mapConfidence != null ? mapConfidence * 100 : null));
  const scored = useRuntimeSnapshot(({ mapConfidence, slamLost }) => mapConfidence !== null || slamLost);
  const x = useRuntimeSnapshot(({ pose }) => measure(pose?.x, 2));
  const y = useRuntimeSnapshot(({ pose }) => measure(pose?.y, 2));
  const heading = useRuntimeSnapshot(({ pose }) => measure(pose && norm360(Math.round(thetaRadToHeading(pose.theta)))));
  const place = `X ${x}, Y ${y} meters, heading ${heading} degrees`;
  const sure = lost ? 'Position lost, last estimate' : `Position ${confidence} percent sure,`;
  return (
    <Text
      accessibilityLabel={scored ? `${sure} ${place}` : `BB-8 is at ${place}`}
      maxFontSizeMultiplier={1.3}
      numberOfLines={1}
      style={styles.pose}
    >
      {scored ? (
        <>
          {/* First, so that running out of room never hides it. */}
          <Text style={lost ? styles.lost : styles.sure}>{lost ? 'Lost' : `${confidence}%`}</Text>
          {'   '}X {x}{'   '}Y {y}{'   '}{heading}°
        </>
      ) : (
        <>X {x} m{'   '}Y {y} m{'   '}{heading}°</>
      )}
    </Text>
  );
}

export function MapBody() {
  const runtime = useRuntime();
  const map = useRef<MapHandle>(null);
  const [following, setFollowing] = useState(true);
  const [layers, setLayers] = useState<MapLayers>({ grid: true, path: true, bumps: true, particles: true });
  const [clearing, setClearing] = useState(false);
  const hasParticles = useRuntimeSnapshot(snapshot => snapshot.mapParticles !== null);
  const stopFollowing = useCallback(() => setFollowing(false), []);

  return (
    <View style={styles.body}>
      <View style={styles.map}>
        <MapCanvas ref={map} layers={layers} following={following} onPan={stopFollowing} />
        {clearing
          ? <Notice text="Clear the map and make this spot home?" />
          : <MapNotice />}
        <View pointerEvents="box-none" style={styles.chips}>
          {LAYERS.filter(([layer]) => layer !== 'particles' || hasParticles).map(([layer, label]) => (
            <Chip
              key={layer}
              label={label}
              on={layers[layer]}
              onPress={() => setLayers(current => ({ ...current, [layer]: !current[layer] }))}
            />
          ))}
          <View style={styles.apart}>
            <Chip label="Clear" accessibilityLabel="Clear the map" onPress={() => setClearing(true)} />
          </View>
        </View>
      </View>
      {clearing ? (
        <View style={styles.keys}>
          <TapKey label="Keep map" onPress={() => setClearing(false)} />
          <TapKey
            label="Clear map"
            onPress={() => {
              runtime.resetMap();
              setClearing(false);
            }}
          />
        </View>
      ) : (
        <View style={styles.keys}>
          <TapKey
            label="I’m at home"
            accessibilityHint="Put BB-8 on its starting spot, facing the same way, before pressing"
            onPress={() => runtime.reanchorHome()}
          />
          <TapKey
            label="Follow"
            accessibilityLabel="Follow BB-8"
            latched={following}
            onPress={() => setFollowing(current => !current)}
          />
          <TapKey
            label="Fit"
            accessibilityLabel="Show the whole map"
            onPress={() => {
              stopFollowing();
              map.current?.fit();
            }}
          />
        </View>
      )}
    </View>
  );
}

type ChipProps = { label: string; accessibilityLabel?: string; on?: boolean; onPress: () => void };

/** A small button over the map; with `on`, a layer switch. */
function Chip({ label, accessibilityLabel, on, onPress }: ChipProps) {
  const { gesture, pressed, button } = useTap(onPress);
  const toggle = on === undefined ? {} : {
    accessibilityRole: 'switch', accessibilityState: { checked: on }, accessibilityLabel: `${label} layer`,
  } as const;
  return (
    <GestureDetector gesture={gesture}>
      <View {...button} accessibilityLabel={accessibilityLabel} {...toggle} style={styles.chip}>
        <View style={[styles.chipFace, (on === false || pressed) && styles.chipOff]}>
          <Text maxFontSizeMultiplier={1.2} style={[styles.chipText, on === false && styles.chipTextOff]}>{label}</Text>
        </View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  pose: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
  sure: { color: colors.cream, fontFamily: fonts.medium },
  lost: { color: colors.danger, fontFamily: fonts.medium },
  body: { flex: 1 },
  map: { flex: 1 },
  chips: { position: 'absolute', top: 0, left: 8, right: 8, flexDirection: 'row', flexWrap: 'wrap' },
  apart: { marginLeft: 'auto' },
  chip: { minHeight: touchTarget, minWidth: touchTarget, paddingHorizontal: 2, justifyContent: 'center' },
  chipFace: {
    paddingHorizontal: 10, paddingVertical: 5, alignItems: 'center',
    borderWidth: 1.5, borderColor: colors.line, backgroundColor: colors.panel,
  },
  chipOff: { borderColor: colors.lineDim, backgroundColor: colors.space },
  chipText: { color: colors.white, fontFamily: fonts.medium, fontSize: 13, lineHeight: 18 },
  chipTextOff: { color: colors.muted, textDecorationLine: 'line-through' },
  keys: { flexDirection: 'row', gap: space.sm, paddingHorizontal: EDGE, paddingVertical: space.sm },
});
