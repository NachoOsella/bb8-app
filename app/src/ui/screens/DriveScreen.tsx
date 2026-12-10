import { useCallback, useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { AimCue } from '../components/AimCue';
import { AimDial } from '../components/AimDial';
import { AimPanel } from '../components/AimPanel';
import { ColorPicker } from '../components/ColorPicker';
import { Contact } from '../components/Contact';
import { DriveKeys } from '../components/DriveKeys';
import { Faceplate } from '../components/Faceplate';
import type { DragHandle } from '../components/fingerTracker';
import { HeaderLink } from '../components/HeaderLink';
import { HexButton } from '../components/HexButton';
import { Joystick } from '../components/Joystick';
import { Rail } from '../components/Rail';
import { RecordingPanel } from '../components/RecordingPanel';
import { SpeedSwitch } from '../components/SpeedSwitch';
import { SpeedTrace, type Trace } from '../components/SpeedTrace';
import { SteeringSwitch } from '../components/SteeringSwitch';
import { Label, Reading, Title } from '../components/Type';
import { powerStatus } from '../format';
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
  const ledColor = useRuntimeSnapshot(snapshot => snapshot.ledColor);
  const compact = useWindowDimensions().height < COMPACT_HEIGHT;
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  const patrolling = useRuntimeSnapshot(snapshot => snapshot.mode === 'patrol');
  const autonomous = useRuntimeSnapshot(snapshot => snapshot.mode !== 'manual');
  const recording = useRuntimeSnapshot(snapshot => snapshot.recording);
  const unaimed = useRuntimeSnapshot(({ steering, aligned, mode }) => steering === 'room' && !aligned && mode === 'manual');
  const well = useRef<DragHandle>(null);
  const trace = useRef<Trace>([]);

  const drive = useCallback((x: number, y: number) => runtime.setJoystick(x, y), [runtime]);
  const release = useCallback(() => void runtime.releaseJoystick(), [runtime]);
  const turn = useCallback((degrees: number) => runtime.setAimHeading(degrees), [runtime]);
  const setColor = useCallback((rgb: Rgb) => runtime.setMainLed(rgb), [runtime]);

  const stop = useCallback(() => {
    void runtime.emergencyStop();
    // Without this, a finger still on the well would move BB-8 again: the joystick at its next
    // heartbeat, the aim dial at its next move.
    well.current?.cancel();
  }, [runtime]);

  return (
    <Faceplate
      header={sheet ? <SheetHeader sheet={sheet} onClose={onClose} /> : <DriveHeader onOpen={onOpen} />}
      corner={aiming ? undefined : autonomous
        ? <Label color={colors.cream} numberOfLines={2}>{'Touch dial\nto drive'}</Label>
        : <SteeringSwitch />}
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
      {sheet ? <SheetBody sheet={sheet} /> : (
        <ScrollView overScrollMode="never" contentContainerStyle={styles.panels}>
          {aiming ? <AimPanel compact={compact} /> : (
            <>
              {unaimed && <AimCue />}
              <SpeedTrace kept={trace} compact={compact || unaimed} />
              <View style={styles.rail}><Rail /></View>
              <View style={[styles.panel, compact && styles.panelCompact]}>
                <SpeedSwitch value={maxSpeed} compact={compact} onChange={speed => runtime.setMaxSpeed(speed)} />
                {recording ? <RecordingPanel /> : <ColorPicker value={ledColor} onChange={setColor} />}
              </View>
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
        <View style={styles.name}>
          <Title>{device?.name ?? 'BB-8'}</Title>
          <TailSwitch />
        </View>
        {battery && power && (
          <View
            accessible
            accessibilityLabel={`Battery ${power.label}, ${battery.voltage.toFixed(2)} volts`}
            style={styles.battery}
          >
            <Reading>{battery.voltage.toFixed(2)}<Text style={styles.unit}> V</Text></Reading>
            <Label color={power.color}>Battery {power.label}</Label>
          </View>
        )}
      </View>
      <View style={styles.links}>
        <HeaderLink label="Sessions" disabled={aiming} onPress={() => onOpen('sessions')} />
        <HeaderLink label="Diagnostics" disabled={aiming} onPress={() => onOpen('diagnostics')} />
        <HeaderLink label="Disconnect" accessibilityLabel="Disconnect BB-8" onPress={() => void runtime.disconnect()} />
      </View>
    </>
  );
}

/** The blue light on BB-8's back, which tells its back from its front. */
function TailSwitch() {
  const runtime = useRuntime();
  const on = useRuntimeSnapshot(snapshot => snapshot.tailLight);
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel="Blue tail light"
      accessibilityState={{ checked: on }}
      hitSlop={{ top: 14, bottom: 14, right: 12 }}
      onPress={() => runtime.setTailLight(!on)}
      style={styles.tail}
    >
      <View style={[styles.lamp, on && styles.lampOn]} />
      <Label>Tail light {on ? 'on' : 'off'}</Label>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  panels: { flexGrow: 1 },
  rail: { paddingHorizontal: EDGE },
  panel: { gap: 10, paddingTop: 8, paddingBottom: 10 },
  panelCompact: { gap: 2, paddingTop: 2, paddingBottom: 4 },
  keys: { paddingTop: 4, paddingBottom: 6 },
  stop: { color: '#FFFFFF', fontFamily: fonts.bold, fontSize: 24, lineHeight: 30, letterSpacing: 0.5 },
  robot: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md },
  name: { flexShrink: 1 },
  tail: { flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 20 },
  lamp: { width: 9, height: 9, borderRadius: 5, borderWidth: 1.5, borderColor: colors.faint },
  lampOn: { borderColor: colors.tail, backgroundColor: colors.tail, boxShadow: '0 0 8px #4DA3FF' },
  battery: { alignItems: 'flex-end' },
  unit: { color: colors.muted, fontFamily: fonts.regular, fontSize: 16 },
  links: { flexDirection: 'row', justifyContent: 'space-between', marginTop: space.xs },
});
