import { useCallback, useRef } from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { AimCue } from '../components/AimCue';
import { AimDial } from '../components/AimDial';
import { AimPanel } from '../components/AimPanel';
import { Contact } from '../components/Contact';
import { DriveKeys } from '../components/DriveKeys';
import { Faceplate } from '../components/Faceplate';
import type { DragHandle } from '../components/fingerTracker';
import { HeaderLink } from '../components/HeaderLink';
import { HexButton } from '../components/HexButton';
import { Joystick } from '../components/Joystick';
import { RecordingPanel } from '../components/RecordingPanel';
import { SpeedSwitch } from '../components/SpeedSwitch';
import { Label, Reading, Title } from '../components/Type';
import { measure, MODES, powerStatus } from '../format';
import { useGamepad } from '../hooks/useGamepad';
import { usePhoneHeading } from '../hooks/usePhoneHeading';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { SheetBody, SheetHeader, type SheetName } from '../sheets/Sheet';
import { COMPACT_HEIGHT, colors, EDGE, fonts, space } from '../theme';

type Props = { sheet: SheetName | null; onOpen: (sheet: SheetName) => void; onClose: () => void };

/**
 * Mounted only while the robot is ready; unmounting stops it. Re-rendering it re-renders the
 * joystick, so select only what rarely changes here: live readings belong in their own leaves.
 */
export function DriveScreen({ sheet, onOpen, onClose }: Props) {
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
  const pad = useGamepad();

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
      header={sheet ? <SheetHeader sheet={sheet} onClose={onClose} /> : <DriveHeader onOpen={onOpen} />}
      corner={!aiming && autonomous
        ? <Label color={colors.cream} numberOfLines={2}>{'Touch dial\nto drive'}</Label>
        : undefined}
      main={size => (
        aiming
          ? <AimDial ref={well} size={size} onHeading={turn} />
          : <Joystick ref={well} size={size} onVector={drive} onRelease={release} />
      )}
      side={size => (
        <Contact onContact={stop}>
          <HexButton
            size={size}
            fill={colors.red}
            pressedFill={colors.redPressed}
            stroke={colors.white}
            accessibilityLabel="Stop BB-8"
            onPress={stop}
          >
            <Text maxFontSizeMultiplier={1.2} style={styles.stop}>STOP</Text>
          </HexButton>
        </Contact>
      )}
    >
      {sheet ? <SheetBody sheet={sheet} onOpen={onOpen} onClose={onClose} /> : (
        <ScrollView overScrollMode="never" contentContainerStyle={[styles.panels, compact && styles.panelsCompact]}>
          {aiming ? <AimPanel compact={compact} /> : (
            <>
              <DriveReadout />
              {pad && <PadLine name={pad} />}
              {unaimed && <AimCue />}
              {recording && <RecordingPanel />}
              <SpeedSwitch value={maxSpeed} onChange={speed => runtime.setMaxSpeed(speed)} />
            </>
          )}
        </ScrollView>
      )}
      {/* Outside the scroll, so Stop patrol and Stop rec stay on screen at any text size. */}
      {!sheet && !aiming && (
        <View style={styles.keys}>
          <DriveKeys patrolling={patrolling} recording={recording} onMap={() => onOpen('map')} />
        </View>
      )}
    </Faceplate>
  );
}

/** The connected gamepad, so the driver knows its buttons are live (ADR-047). */
function PadLine({ name }: { name: string }) {
  return (
    <View accessible accessibilityLabel={`Gamepad connected: ${name}`} style={styles.pad}>
      <Label numberOfLines={1}>{`Gamepad · ${name}`}</Label>
    </View>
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

function DriveHeader({ onOpen }: { onOpen: (sheet: SheetName) => void }) {
  const runtime = useRuntime();
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  const battery = useRuntimeSnapshot(snapshot => snapshot.battery);
  // Set forward and Cancel are in the panel a sheet would cover.
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  const power = battery && powerStatus(battery);

  return (
    <>
      <View style={styles.robot}>
        <Title>{device?.name ?? 'BB-8'}</Title>
        {battery && power && (
          <View
            accessible
            accessibilityLabel={`Battery ${power.label}, ${battery.voltage.toFixed(2)} volts`}
            style={styles.battery}
          >
            <View style={[styles.batteryDot, { backgroundColor: power.color }]} />
            <Reading style={styles.voltage}>{battery.voltage.toFixed(2)}<Text style={styles.unit}> V</Text></Reading>
            <Label color={power.color}>{power.label}</Label>
          </View>
        )}
      </View>
      <View style={styles.links}>
        <HeaderLink label="Stats" disabled={aiming} onPress={() => onOpen('sessions')} />
        <HeaderLink label="Setup" disabled={aiming} onPress={() => onOpen('setup')} />
        <HeaderLink label="Disconnect" accessibilityLabel="Disconnect BB-8" onPress={() => void runtime.disconnect()} />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  panels: { flexGrow: 1, justifyContent: 'center', gap: 18, paddingVertical: 12 },
  panelsCompact: { gap: 12, paddingVertical: 6 },
  readout: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: EDGE },
  metric: { flex: 1 },
  pad: { paddingHorizontal: EDGE },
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
  keys: { paddingTop: 4, paddingBottom: 6 },
  stop: { color: '#FFFFFF', fontFamily: fonts.bold, fontSize: 24, lineHeight: 30, letterSpacing: 0.5 },
  robot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md },
  battery: { flexDirection: 'row', alignItems: 'baseline', gap: 7 },
  batteryDot: { width: 7, height: 7, borderRadius: 4, alignSelf: 'center' },
  voltage: { fontSize: 18, lineHeight: 22 },
  unit: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14 },
  links: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 2 },
});
