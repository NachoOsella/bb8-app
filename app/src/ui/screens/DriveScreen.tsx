import { useCallback, useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { AimDial } from '../components/AimDial';
import { AimPanel } from '../components/AimPanel';
import { CAP, CAP_RING } from '../components/Cap';
import { ColorPicker } from '../components/ColorPicker';
import { Disc } from '../components/Disc';
import { Faceplate } from '../components/Faceplate';
import type { DragHandle } from '../components/fingerTracker';
import { Joystick } from '../components/Joystick';
import { Melt } from '../components/Melt';
import { Seam } from '../components/Seam';
import { SpeedSwitch } from '../components/SpeedSwitch';
import { powerStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { COMPACT_HEIGHT, colors, space, touchTarget } from '../theme';

/** Mounted only while the robot is ready; unmounting stops it. */
export function DriveScreen() {
  const runtime = useRuntime();
  const maxSpeed = useRuntimeSnapshot(snapshot => snapshot.maxSpeed);
  const ledColor = useRuntimeSnapshot(snapshot => snapshot.ledColor);
  const compact = useWindowDimensions().height < COMPACT_HEIGHT;
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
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
      header={<DriveHeader />}
      main={size => (
        <>
          {aiming
            ? <AimDial ref={well} size={size} onHeading={turn} />
            : <Joystick ref={well} size={size} onVector={drive} onRelease={release} />}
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
      <ScrollView overScrollMode="never" contentContainerStyle={styles.panels}>
        {aiming ? <AimPanel compact={compact} /> : (
          <>
            <View style={[styles.panel, styles.lightPanel, compact && styles.panelCompact]}>
              <ColorPicker value={ledColor} onChange={setColor} />
            </View>
            <Seam />
            <View style={[styles.panel, compact && styles.panelCompact]}>
              <SpeedSwitch value={maxSpeed} compact={compact} onChange={speed => runtime.setMaxSpeed(speed)} />
            </View>
          </>
        )}
      </ScrollView>
      <Seam />
    </Faceplate>
  );
}

function DriveHeader() {
  const runtime = useRuntime();
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  const battery = useRuntimeSnapshot(snapshot => snapshot.battery);
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  const power = battery && powerStatus(battery);

  return (
    <View style={styles.header}>
      <View style={styles.robot}>
        <Text accessibilityRole="header" maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.title}>
          {device?.name ?? 'BB-8'}
        </Text>
        <View style={styles.actions}>
          <Text
            accessibilityLiveRegion="polite"
            maxFontSizeMultiplier={1.3}
            numberOfLines={1}
            style={[styles.muted, styles.state]}
          >
            Connected
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Aim BB-8"
            accessibilityState={{ disabled: aiming }}
            disabled={aiming}
            onPress={() => void runtime.beginAim()}
            style={({ pressed }) => [styles.action, (pressed || aiming) && styles.dimmed]}
          >
            <Text maxFontSizeMultiplier={1.3} style={[styles.muted, styles.aim]}>Aim</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Disconnect BB-8"
            onPress={() => void runtime.disconnect()}
            style={({ pressed }) => [styles.action, pressed && styles.dimmed]}
          >
            <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={[styles.muted, styles.link]}>Disconnect</Text>
          </Pressable>
        </View>
      </View>
      {battery && power && (
        <View
          accessible
          accessibilityLabel={`Battery ${power.label}, ${battery.voltage.toFixed(2)} volts`}
          style={styles.battery}
        >
          <Text maxFontSizeMultiplier={1.3} style={styles.title}>{battery.voltage.toFixed(2)} V</Text>
          <View style={[styles.pill, { backgroundColor: power.surface }]}>
            <Text maxFontSizeMultiplier={1.3} style={[styles.pillText, { color: power.color }]}>{power.label}</Text>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panels: { flexGrow: 1 },
  panel: { flexGrow: 1, justifyContent: 'center', paddingVertical: 12 },
  lightPanel: { paddingBottom: space.xs },
  panelCompact: { paddingTop: 6, paddingBottom: 6 },
  stop: { color: '#FFFFFF', fontSize: 25, fontWeight: '700', letterSpacing: 0.5 },
  header: { flexDirection: 'row', alignItems: 'flex-end' },
  robot: { flex: 1 },
  title: {
    color: colors.ink, fontSize: 26, lineHeight: 32, fontWeight: '500', letterSpacing: -0.3,
    fontVariant: ['tabular-nums'],
  },
  muted: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  // One line of text, but each action reaches 48 dp by growing up over the name.
  actions: { flexDirection: 'row', alignItems: 'flex-end', marginTop: 20 - touchTarget },
  state: { flexShrink: 1 },
  action: { minWidth: touchTarget, minHeight: touchTarget, justifyContent: 'flex-end', alignItems: 'center', paddingHorizontal: 10 },
  link: { textDecorationLine: 'underline' },
  aim: { color: colors.ink, fontWeight: '500', textDecorationLine: 'underline' },
  dimmed: { opacity: 0.5 },
  battery: { alignItems: 'flex-end' },
  pill: { paddingHorizontal: 10, borderRadius: 10 },
  pillText: { fontSize: 13, lineHeight: 20, fontWeight: '500' },
});
