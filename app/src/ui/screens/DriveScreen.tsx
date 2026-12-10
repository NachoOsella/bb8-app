import { useCallback, useRef } from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { AimDial } from '../components/AimDial';
import { AimPanel } from '../components/AimPanel';
import { CAP, CAP_RING } from '../components/Cap';
import { ColorPicker } from '../components/ColorPicker';
import { Disc } from '../components/Disc';
import { DriveKeys } from '../components/DriveKeys';
import { Faceplate } from '../components/Faceplate';
import type { DragHandle } from '../components/fingerTracker';
import { HeaderLink } from '../components/HeaderLink';
import { Joystick } from '../components/Joystick';
import { LivePanel } from '../components/LivePanel';
import { Melt } from '../components/Melt';
import { Seam } from '../components/Seam';
import { SpeedSwitch } from '../components/SpeedSwitch';
import { powerStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { SheetBody, SheetHeader, type SheetName } from '../sheets/Sheet';
import { COMPACT_HEIGHT, colors, space } from '../theme';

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
  const recording = useRuntimeSnapshot(snapshot => snapshot.recording);
  const well = useRef<DragHandle>(null);

  const drive = useCallback((x: number, y: number) => runtime.setJoystick(x, y), [runtime]);
  const release = useCallback(() => void runtime.releaseJoystick(), [runtime]);
  const turn = useCallback((degrees: number) => runtime.setAimHeading(degrees), [runtime]);
  const setColor = useCallback((rgb: Rgb) => runtime.setMainLed(rgb), [runtime]);

  const stop = () => {
    void runtime.emergencyStop();
    // Without this, a finger still on the well would move BB-8 again: the joystick at its next
    // heartbeat, the aim dial at its next move.
    well.current?.cancel();
  };

  return (
    <Faceplate
      header={sheet ? <SheetHeader sheet={sheet} onClose={onClose} /> : <DriveHeader onOpen={onOpen} />}
      main={size => (
        <>
          {aiming
            ? <AimDial ref={well} size={size} onHeading={turn} />
            : <Joystick ref={well} size={size} onVector={drive} onRelease={release} />}
          {patrolling && (
            <View pointerEvents="none" style={[styles.takeOver, { paddingTop: size * 0.1 }]}>
              <Text maxFontSizeMultiplier={1.2} style={styles.takeOverText}>Touch to drive</Text>
            </View>
          )}
          <Melt size={size} color={colors.orange} endScale={CAP * CAP_RING} />
        </>
      )}
      side={size => (
        // Raw touch start: fires on contact even while another finger holds the joystick responder,
        // which blocks onPress. onPress remains for TalkBack and switch access.
        <Disc
          size={size}
          color={colors.red}
          pressedColor={colors.redPressed}
          accessibilityLabel="Stop BB-8"
          onTouchStart={stop}
          onPress={stop}
        >
          <Melt size={size} color={colors.ink} />
          <Text maxFontSizeMultiplier={1.2} style={styles.stop}>STOP</Text>
        </Disc>
      )}
    >
      {sheet ? <SheetBody sheet={sheet} /> : (
        <ScrollView overScrollMode="never" contentContainerStyle={styles.panels}>
          {aiming ? <AimPanel compact={compact} /> : (
            <>
              {patrolling || recording
                ? <LivePanel patrolling={patrolling} recording={recording} compact={compact} />
                : (
                  <View style={[styles.panel, styles.lightPanel, compact && styles.panelCompact]}>
                    <ColorPicker value={ledColor} onChange={setColor} />
                  </View>
                )}
              <Seam />
              <View style={[styles.panel, compact && styles.panelCompact]}>
                <SpeedSwitch value={maxSpeed} compact={compact} onChange={speed => runtime.setMaxSpeed(speed)} />
              </View>
            </>
          )}
        </ScrollView>
      )}
      {/* Outside the scroll, so Stop patrol and Stop rec stay on screen at any text size. */}
      {!sheet && !aiming && (
        <View style={compact ? styles.keysCompact : styles.keys}>
          <DriveKeys patrolling={patrolling} recording={recording} />
        </View>
      )}
      <Seam />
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
  const roomy = useWindowDimensions().width >= 340;

  return (
    <>
      <View style={styles.robot}>
        <Text accessibilityRole="header" maxFontSizeMultiplier={1.15} numberOfLines={1} style={[styles.title, styles.name]}>
          {device?.name ?? 'BB-8'}
        </Text>
        {battery && power && (
          <View
            accessible
            accessibilityLabel={`Battery ${power.label}, ${battery.voltage.toFixed(2)} volts`}
            style={styles.battery}
          >
            <View style={[styles.pill, { backgroundColor: power.surface }]}>
              <Text maxFontSizeMultiplier={1.15} style={[styles.pillText, { color: power.color }]}>{power.label}</Text>
            </View>
            <Text maxFontSizeMultiplier={1.15} style={styles.title}>{battery.voltage.toFixed(2)} V</Text>
          </View>
        )}
      </View>
      <View style={styles.links}>
        {roomy && (
          <Text maxFontSizeMultiplier={1.15} numberOfLines={1} style={styles.state}>Connected</Text>
        )}
        <HeaderLink label="Sessions" disabled={aiming} onPress={() => onOpen('sessions')} />
        <HeaderLink label="Diagnostics" disabled={aiming} onPress={() => onOpen('diagnostics')} />
        <HeaderLink label="Disconnect" accessibilityLabel="Disconnect BB-8" onPress={() => void runtime.disconnect()} />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  panels: { flexGrow: 1 },
  panel: { flexGrow: 1, justifyContent: 'center', paddingVertical: 12 },
  lightPanel: { paddingBottom: space.xs },
  panelCompact: { paddingTop: 3, paddingBottom: 3 },
  keys: { paddingBottom: space.md },
  keysCompact: { paddingBottom: space.xs },
  takeOver: { position: 'absolute', top: 0, left: 0, right: 0, alignItems: 'center' },
  takeOverText: { color: colors.bone, fontSize: 14, lineHeight: 20 },
  stop: { color: '#FFFFFF', fontSize: 25, fontWeight: '700', letterSpacing: 0.5 },
  robot: { flexDirection: 'row', justifyContent: 'space-between', gap: space.sm },
  name: { flexShrink: 1 },
  title: {
    color: colors.ink, fontSize: 26, lineHeight: 32, fontWeight: '500', letterSpacing: -0.3,
    fontVariant: ['tabular-nums'],
  },
  links: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', marginRight: -7 },
  state: { flexShrink: 1, paddingRight: 7, color: colors.muted, fontSize: 14, lineHeight: 20 },
  battery: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  pill: { paddingHorizontal: 10, borderRadius: 10 },
  pillText: { fontSize: 13, lineHeight: 20, fontWeight: '500' },
});
