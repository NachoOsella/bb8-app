import { useCallback, useRef } from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { AimCue } from '../components/AimCue';
import { AimDial } from '../components/AimDial';
import { AimPanel } from '../components/AimPanel';
import { Button } from '../components/Button';
import { DriveKeys } from '../components/DriveKeys';
import { Faceplate } from '../components/Faceplate';
import type { DragHandle } from '../components/fingerTracker';
import { HeaderLink } from '../components/HeaderLink';
import { Joystick } from '../components/Joystick';
import { RecordingPanel } from '../components/RecordingPanel';
import { SpeedSwitch } from '../components/SpeedSwitch';
import { TopBar } from '../components/TopBar';
import { Body, Label, Reading } from '../components/Type';
import { measure, MODES } from '../format';
import { usePhoneHeading } from '../hooks/usePhoneHeading';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { SheetBody, SheetHeader, type SheetName } from '../sheets/Sheet';
import { COMPACT_HEIGHT, colors, EDGE, fonts, space } from '../theme';

type Props = {
  sheet: SheetName | null;
  onOpen: (sheet: SheetName) => void;
  /** Up one level from the open sheet. */
  onBack: () => void;
  onClose: () => void;
};

/**
 * Mounted only while the robot is ready; unmounting stops it. Re-rendering it re-renders the
 * joystick, so select only what rarely changes here: live readings belong in their own leaves.
 * A sheet opens over the top bar and the stage; the dial only shrinks, so BB-8 keeps going.
 */
export function DriveScreen({ sheet, onOpen, onBack, onClose }: Props) {
  const runtime = useRuntime();
  const maxSpeed = useRuntimeSnapshot(snapshot => snapshot.maxSpeed);
  const compact = useWindowDimensions().height < COMPACT_HEIGHT;
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  const patrolling = useRuntimeSnapshot(snapshot => snapshot.mode === 'patrol');
  const autonomous = useRuntimeSnapshot(snapshot => snapshot.mode !== 'manual');
  const recording = useRuntimeSnapshot(snapshot => snapshot.recording);
  const unaimed = useRuntimeSnapshot(({ steering, aligned, mode }) => steering === 'room' && !aligned && mode === 'manual');
  const well = useRef<DragHandle>(null);
  usePhoneHeading();

  const drive = useCallback((x: number, y: number) => runtime.setJoystick(x, y), [runtime]);
  const release = useCallback(() => void runtime.releaseJoystick(), [runtime]);
  const turn = useCallback((degrees: number) => runtime.setAimHeading(degrees), [runtime]);

  const stop = useCallback(() => {
    void runtime.emergencyStop();
    // Without this, a finger still on the well would move BB-8 again: the joystick at its next
    // heartbeat, the aim dial at its next move.
    well.current?.cancel();
  }, [runtime]);

  return (
    <Faceplate
      topBar={sheet ? <SheetHeader sheet={sheet} onBack={onBack} onClose={onClose} /> : <DriveTopBar onOpen={onOpen} />}
      actions={!sheet && !aiming
        ? <DriveKeys patrolling={patrolling} recording={recording} onMap={() => onOpen('map')} />
        : undefined}
      deck={{
        dial: sheet ? 'compact' : 'full',
        onStop: stop,
        main: size => (
          aiming
            ? <AimDial ref={well} size={size} onHeading={turn} />
            : <Joystick ref={well} size={size} onVector={drive} onRelease={release} />
        ),
      }}
    >
      {sheet ? <SheetBody sheet={sheet} onOpen={onOpen} onClose={onClose} /> : (
        <ScrollView overScrollMode="never" contentContainerStyle={[styles.panels, compact && styles.panelsCompact]}>
          {aiming ? <AimPanel compact={compact} /> : (
            <>
              <View style={styles.links}>
                <HeaderLink label="Stats" onPress={() => onOpen('sessions')} />
                <HeaderLink label="Disconnect" accessibilityLabel="Disconnect BB-8" onPress={() => void runtime.disconnect()} />
              </View>
              <DriveReadout />
              {autonomous && <Body color={colors.cream} style={styles.edge}>Touch the dial to take over.</Body>}
              {unaimed && <AimCue />}
              {recording && <RecordingPanel />}
              <SpeedSwitch value={maxSpeed} onChange={speed => runtime.setMaxSpeed(speed)} />
            </>
          )}
        </ScrollView>
      )}
    </Faceplate>
  );
}

/** Calm single-row live telemetry: speed, session distance, and current driving mode. */
function DriveReadout() {
  const speed = useRuntimeSnapshot(({ latestSample }) =>
    measure(latestSample && Math.hypot(latestSample.vx ?? 0, latestSample.vy ?? 0) / 1000, 2));
  const distance = useRuntimeSnapshot(({ liveStats }) => measure(liveStats?.distanceM ?? 0, 1));
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  const autonomous = mode === 'manual' ? null : MODES[mode];

  return (
    <View style={styles.readout}>
      <View accessible accessibilityLabel={`Speed ${speed} meters per second`} style={styles.metric}>
        <Label>Speed</Label>
        <Reading style={styles.metricValue}>{speed}<Text style={styles.unit}> m/s</Text></Reading>
      </View>
      <View accessible accessibilityLabel={`Distance ${distance} meters`} style={styles.metric}>
        <Label>Distance</Label>
        <Reading style={styles.metricValue}>{distance}<Text style={styles.unit}> m</Text></Reading>
      </View>
      <View style={styles.modeSlot}>
        <View style={[styles.modePill, autonomous && styles.modePillActive]}>
          <Label maxFontSizeMultiplier={1} color={autonomous ? colors.inkOnCream : colors.muted}>
            {autonomous?.tab ?? 'Manual'}
          </Label>
        </View>
      </View>
    </View>
  );
}

function DriveTopBar({ onOpen }: { onOpen: (sheet: SheetName) => void }) {
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  // Set forward and Cancel are in the panel a sheet would cover.
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  return (
    <TopBar
      title={device?.name ?? 'BB-8'}
      size="heading"
      trailing={aiming ? undefined : (
        <Button variant="quiet" label="Menu" accessibilityLabel="Open the menu" onPress={() => onOpen('setup')} />
      )}
    />
  );
}

const styles = StyleSheet.create({
  panels: { flexGrow: 1, justifyContent: 'center', gap: 18, paddingVertical: 12 },
  panelsCompact: { gap: 12, paddingVertical: 6 },
  readout: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: EDGE },
  metric: { flex: 1 },
  metricValue: { fontSize: 24, lineHeight: 29 },
  modeSlot: { alignItems: 'flex-end' },
  modePill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
    borderColor: colors.lineDim,
    backgroundColor: colors.panel,
  },
  modePillActive: { borderColor: colors.cream, backgroundColor: colors.cream },
  unit: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14 },
  links: { flexDirection: 'row', gap: space.lg, paddingHorizontal: EDGE },
  edge: { paddingHorizontal: EDGE },
});
