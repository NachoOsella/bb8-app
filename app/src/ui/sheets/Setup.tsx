import { useCallback } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { ColorPicker } from '../components/ColorPicker';
import { Key } from '../components/Key';
import { Rail } from '../components/Rail';
import { SteeringSwitch } from '../components/SteeringSwitch';
import { Body, Label } from '../components/Type';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';

export function SetupSubtitle() {
  const steering = useRuntimeSnapshot(snapshot => snapshot.steering);
  const tailLight = useRuntimeSnapshot(snapshot => snapshot.tailLight);
  return (
    <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.subtitle}>
      {steering === 'room' ? 'Steer from Me' : 'Steer from BB-8'} · Tail light {tailLight ? 'on' : 'off'}
    </Text>
  );
}

export function SetupBody({ onOpenDiagnostics, onOpenPersonality, onClose }: {
  onOpenDiagnostics: () => void; onOpenPersonality: () => void; onClose: () => void;
}) {
  const runtime = useRuntime();
  const ledColor = useRuntimeSnapshot(snapshot => snapshot.ledColor);
  const tailLight = useRuntimeSnapshot(snapshot => snapshot.tailLight);
  const aligned = useRuntimeSnapshot(snapshot => snapshot.aligned);
  const steering = useRuntimeSnapshot(snapshot => snapshot.steering);
  const followPhone = useRuntimeSnapshot(snapshot => snapshot.followPhone);
  const setColor = useCallback((rgb: Rgb) => runtime.setMainLed(rgb), [runtime]);

  const startAim = () => {
    onClose();
    void runtime.beginAim();
  };

  return (
    <ScrollView overScrollMode="never" contentContainerStyle={styles.content}>
      <View style={styles.section}>
        <SteeringSwitch />
        <View style={styles.aimRow}>
          <Key
            label={aligned ? 'Re-aim BB-8' : 'Aim BB-8'}
            accessibilityLabel="Aim BB-8"
            latched={!aligned}
            onPress={startAim}
          />
        </View>
        {steering === 'room' && (
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel="Follow my phone"
            accessibilityState={{ checked: followPhone }}
            onPress={() => runtime.setFollowPhone(!followPhone)}
            style={({ pressed }) => [styles.toggleRow, pressed && styles.pressed]}
          >
            <View style={styles.toggleText}>
              <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Follow my phone</Text>
              <Body>Extra mode: when you turn, up turns with you. Off is the Sphero way.</Body>
            </View>
            <View style={[styles.pill, followPhone && styles.pillOn]}>
              <Label color={followPhone ? colors.inkOnCream : colors.muted}>{followPhone ? 'On' : 'Off'}</Label>
            </View>
          </Pressable>
        )}
      </View>

      <View style={styles.rail}><Rail /></View>

      <View style={styles.lights}>
        <ColorPicker value={ledColor} onChange={setColor} />
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel="Blue tail light"
          accessibilityState={{ checked: tailLight }}
          onPress={() => runtime.setTailLight(!tailLight)}
          style={({ pressed }) => [styles.toggleRow, pressed && styles.pressed]}
        >
          <View style={styles.toggleText}>
            <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Blue tail light</Text>
            <Body>Marks BB-8’s back while driving.</Body>
          </View>
          <View style={[styles.pill, tailLight && styles.pillOn]}>
            <View style={[styles.lamp, tailLight && styles.lampOn]} />
            <Label color={tailLight ? colors.inkOnCream : colors.muted}>{tailLight ? 'On' : 'Off'}</Label>
          </View>
        </Pressable>
      </View>

      <View style={styles.rail}><Rail /></View>

      <PredictedWallsRow />
      <AssistedDrivingRow />
      <BetterLocalizationRow />
      <Phase10AutonomyRow />

      <View style={styles.rail}><Rail /></View>

      <View style={styles.section}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open Personality"
          onPress={onOpenPersonality}
          style={({ pressed }) => [styles.linkRow, pressed && styles.pressed]}
        >
          <View style={styles.toggleText}>
            <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Personality</Text>
            <Body>Sounds, light flashes and gestures, and buttons to try each one.</Body>
          </View>
          <Label color={colors.cream}>Open</Label>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open Diagnostics"
          onPress={onOpenDiagnostics}
          style={({ pressed }) => [styles.linkRow, pressed && styles.pressed]}
        >
          <View style={styles.toggleText}>
            <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Diagnostics</Text>
            <Body>Live speed trace, sensors, reply latency and hex packets.</Body>
          </View>
          <Label color={colors.cream}>Open</Label>
        </Pressable>
      </View>
    </ScrollView>
  );
}

/** The Phase 9 research overlay: off unless switched on here, and never in BB-8's way. */
function PredictedWallsRow() {
  const runtime = useRuntime();
  const on = useRuntimeSnapshot(snapshot => snapshot.predictedWalls);
  const notice = useRuntimeSnapshot(snapshot => snapshot.mlNotice);
  return (
    <View style={styles.lights}>
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel="Predicted walls"
        accessibilityHint="Research overlay: walls a model guesses from the map, drawn hatched"
        accessibilityState={{ checked: on }}
        onPress={() => runtime.setPredictedWalls(!on)}
        style={({ pressed }) => [styles.toggleRow, pressed && styles.pressed]}
      >
        <View style={styles.toggleText}>
          <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Predicted walls</Text>
          <Body>Research overlay: hatched walls a model guesses from the map. They never block BB-8.</Body>
          {notice && <Text maxFontSizeMultiplier={1.3} style={styles.notice}>{notice}</Text>}
        </View>
        <View style={[styles.pill, on && styles.pillOn]}>
          <Label color={on ? colors.inkOnCream : colors.muted}>{on ? 'On' : 'Off'}</Label>
        </View>
      </Pressable>
    </View>
  );
}

/** Doc 21: off unless switched on here; corrects the map's drift from bumps and keeps trying to get home. */
function BetterLocalizationRow() {
  const runtime = useRuntime();
  const on = useRuntimeSnapshot(snapshot => snapshot.betterLocalization);
  return (
    <View style={styles.lights}>
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel="Better localization and return home"
        accessibilityHint="Corrects the map's drift from wall bumps and keeps trying to get home"
        accessibilityState={{ checked: on }}
        onPress={() => runtime.setBetterLocalization(!on)}
        style={({ pressed }) => [styles.toggleRow, pressed && styles.pressed]}
      >
        <View style={styles.toggleText}>
          <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Better localization & return home</Text>
          <Body>Straightens the map from wall bumps and keeps trying to get home. Starts the next time BB-8 is at home.</Body>
        </View>
        <View style={[styles.pill, on && styles.pillOn]}>
          <Label color={on ? colors.inkOnCream : colors.muted}>{on ? 'On' : 'Off'}</Label>
        </View>
      </Pressable>
    </View>
  );
}

/** Doc 23: experimental Phase 10 autonomy (off by default, classic Explore fallback). */
function Phase10AutonomyRow() {
  const runtime = useRuntime();
  const on = useRuntimeSnapshot(snapshot => snapshot.phase10Autonomy);
  const preview = useRuntimeSnapshot(snapshot => snapshot.spatialPreviewAvailable);
  const title = preview ? 'Spatial v2 AI (Preview)' : 'Phase 10 autonomy (Exp)';
  return (
    <View style={styles.lights}>
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel={title}
        accessibilityHint="Perimeter-first exploration with session memory, active localization and budgeted return home"
        accessibilityState={{ checked: on }}
        onPress={() => runtime.setPhase10Autonomy(!on)}
        style={({ pressed }) => [styles.toggleRow, pressed && styles.pressed]}
      >
        <View style={styles.toggleText}>
          <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>{title}</Text>
          <Body>{preview
            ? 'Development only; not validated on a real BB-8. Stops on request and falls back to deterministic exploration if inference fails. Off uses Classic.'
            : 'Perimeter-first sawtooth trace, zone tracking, active localization, and conservative return home. Off uses classic Explore.'}</Body>
        </View>
        <View style={[styles.pill, on && styles.pillOn]}>
          <Label color={on ? colors.inkOnCream : colors.muted}>{on ? 'On' : 'Off'}</Label>
        </View>
      </Pressable>
    </View>
  );
}

/** Assisted driving (doc 20): off unless switched on here; it can only slow or bend the joystick. */
function AssistedDrivingRow() {
  const runtime = useRuntime();
  const on = useRuntimeSnapshot(snapshot => snapshot.assistedDriving);
  const notice = useRuntimeSnapshot(snapshot => snapshot.assistNotice);
  return (
    <View style={styles.lights}>
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel="Assisted driving"
        accessibilityHint="Slows or bends the joystick away from obstacles already on the map"
        accessibilityState={{ checked: on }}
        onPress={() => runtime.setAssistedDriving(!on)}
        style={({ pressed }) => [styles.toggleRow, pressed && styles.pressed]}
      >
        <View style={styles.toggleText}>
          <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Assisted driving</Text>
          <Body>Slows or bends the joystick away from walls already on the map. Never faster than your thumb.</Body>
          {notice && <Text maxFontSizeMultiplier={1.3} style={styles.notice}>{notice}</Text>}
        </View>
        <View style={[styles.pill, on && styles.pillOn]}>
          <Label color={on ? colors.inkOnCream : colors.muted}>{on ? 'On' : 'Off'}</Label>
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingVertical: 6 },
  section: { paddingHorizontal: EDGE, paddingVertical: 14, gap: 12 },
  lights: { paddingVertical: 14, gap: 12 },
  rail: { paddingHorizontal: EDGE },
  subtitle: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20 },
  aimRow: { flexDirection: 'row' },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
    minHeight: touchTarget,
    paddingHorizontal: EDGE,
    paddingVertical: 6,
  },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
    minHeight: touchTarget,
  },
  toggleText: { flex: 1, gap: 2 },
  rowTitle: { color: colors.white, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  notice: { color: colors.warning, fontFamily: fonts.regular, fontSize: 13, lineHeight: 18 },
  pressed: { opacity: 0.65 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  pillOn: { borderColor: colors.cream, backgroundColor: colors.cream },
  lamp: { width: 8, height: 8, borderRadius: 4, borderWidth: 1.5, borderColor: colors.faint },
  lampOn: { borderColor: colors.tail, backgroundColor: colors.tail },
});
