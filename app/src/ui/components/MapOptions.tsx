import { useEffect } from 'react';
import { BackHandler, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, EDGE, maxFontSize, radius, space, type } from '../theme';
import { Button } from './Button';
import { ListRow } from './ListRow';
import type { MapLayers } from './MapCanvas';
import { PolicySwitch } from './PolicySwitch';
import { Heading, Label } from './Type';

type Layer = keyof MapLayers;

const LAYERS: readonly { layer: Layer; label: string; spoken: string }[] = [
  { layer: 'path', label: 'Path', spoken: 'Path BB-8 drove' },
  { layer: 'bumps', label: 'Bumps', spoken: 'Bumps' },
  { layer: 'grid', label: 'Grid', spoken: 'Half-meter grid' },
  { layer: 'frontiers', label: 'Frontiers', spoken: 'Frontiers, where the map ends' },
  { layer: 'particles', label: 'Cloud', spoken: 'Cloud of position guesses' },
  { layer: 'hypotheses', label: 'Guesses', spoken: 'Guessed walls and doorways' },
];

type Props = {
  layers: MapLayers;
  onLayer: (layer: Layer) => void;
  onRooms: () => void;
  onAtHome: () => void;
  onTour: () => void;
  onClearMap: () => void;
  onDone: () => void;
};

/**
 * Map options, opened by More: a panel over the canvas only, so the top bar, the action row and the
 * deck stay where they are. Room (Rooms, I'm at home), Drive (Tour, while BB-8 is not driving itself),
 * Show (layers), Explore with (Classic / RL, only when RL is available) and Clear map, which asks in the action row. Android's Back closes it first.
 */
export function MapOptions({ layers, onLayer, onRooms, onAtHome, onTour, onClearMap, onDone }: Props) {
  const room = useRuntimeSnapshot(snapshot => snapshot.room?.name ?? null);
  const idle = useRuntimeSnapshot(snapshot => snapshot.mode === 'manual');
  const hasParticles = useRuntimeSnapshot(snapshot => snapshot.mapParticles !== null);
  const hasGuesses = useRuntimeSnapshot(snapshot => snapshot.phase10?.hypothesisGeometry !== undefined);
  // Classic / RL is for classic Explore; with smarter exploring (or the Spatial v2 preview) it does not apply.
  const rlAvailable = useRuntimeSnapshot(snapshot => snapshot.rlAvailable === true && !snapshot.phase10Autonomy);
  const shown = LAYERS.filter(({ layer }) => (layer !== 'particles' || hasParticles) && (layer !== 'hypotheses' || hasGuesses));

  // Registered after the sheet's own handler, so it runs first (React Native calls the newest first).
  useEffect(() => {
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      onDone();
      return true;
    });
    return () => back.remove();
  }, [onDone]);

  return (
    <View style={styles.panel}>
      <View style={styles.header}>
        <Heading style={styles.title}>Map options</Heading>
        <Button variant="quiet" label="Done" accessibilityLabel="Close map options" onPress={onDone} style={styles.done} />
      </View>
      <ScrollView overScrollMode="never" contentContainerStyle={styles.scroll}>
        <Section first>Room</Section>
        <ListRow
          title="Rooms"
          meta={room ? `This map: ${room}` : 'This map is not saved'}
          accessibilityLabel={room ? `Rooms. This map: ${room}` : 'Rooms. This map is not saved'}
          accessibilityHint="Save this map or load another room"
          onPress={onRooms}
        />
        <ListRow
          title="I’m at home"
          meta="BB-8 is on its home spot, facing the way it started."
          accessibilityHint="Sets BB-8's position to home"
          chevron={false}
          onPress={onAtHome}
        />

        {idle && (
          <>
            <Section>Drive</Section>
            <ListRow
              title="Tour"
              meta="Drives around the floor it already mapped, then goes home."
              accessibilityHint="BB-8 drives by itself for about a minute and a half"
              chevron={false}
              onPress={onTour}
            />
          </>
        )}

        <Section>Show</Section>
        <View style={styles.chips}>
          {shown.map(({ layer, label, spoken }) => (
            <LayerChip key={layer} label={label} spoken={spoken} on={layers[layer]} onPress={() => onLayer(layer)} />
          ))}
        </View>

        {rlAvailable && (
          <>
            <Section>Explore with</Section>
            <View style={styles.edge}><PolicySwitch /></View>
          </>
        )}

        <View style={styles.apart}>
          <ListRow
            title="Clear map"
            meta="Forget this map and start a new one here."
            color={colors.danger}
            chevron={false}
            accessibilityHint="Asks first"
            onPress={onClearMap}
          />
        </View>
      </ScrollView>
    </View>
  );
}

/** A rare, small group name: label size, so the panel's own heading leads. */
function Section({ children, first }: { children: string; first?: boolean }) {
  return <Label accessibilityRole="header" style={[styles.section, first && styles.sectionFirst]}>{children}</Label>;
}

type ChipProps = { label: string; spoken: string; on: boolean; onPress: () => void };

/** A layer switch (visual-system §10.12): on is raised with a cream mark and label; off is a bare outline. */
function LayerChip({ label, spoken, on, onPress }: ChipProps) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={spoken}
      accessibilityState={{ checked: on }}
      onPress={onPress}
      style={styles.chipTarget}
    >
      {({ pressed }) => (
        <View style={[styles.chip, on && styles.chipOn, pressed && styles.chipPressed]}>
          {on && <View style={styles.chipMark} />}
          <Text maxFontSizeMultiplier={maxFontSize.label} style={[type.label, { color: on ? colors.cream : colors.textSecondary }]}>
            {label}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  panel: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: colors.ground, borderTopWidth: 1, borderTopColor: colors.stroke },
  header: { flexDirection: 'row', alignItems: 'center', minHeight: control.height + space.sm, paddingLeft: EDGE, paddingRight: EDGE - 12 },
  title: { flex: 1 },
  done: {},
  scroll: { paddingBottom: space.lg },
  section: { paddingHorizontal: EDGE, marginTop: space.lg, marginBottom: space.xs },
  sectionFirst: { marginTop: space.xs },
  edge: { paddingHorizontal: EDGE, paddingTop: space.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: EDGE - 4, paddingTop: space.xxs },
  chipTarget: { minHeight: control.height, justifyContent: 'center', paddingHorizontal: 4 },
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 32, paddingHorizontal: 12,
    borderRadius: radius.control, borderWidth: 1, borderColor: colors.stroke,
  },
  chipOn: { backgroundColor: colors.raised },
  chipPressed: { backgroundColor: colors.raisedHigh },
  chipMark: { width: control.statusMark, height: control.statusMark, backgroundColor: colors.cream },
  apart: { marginTop: space.lg },
});
