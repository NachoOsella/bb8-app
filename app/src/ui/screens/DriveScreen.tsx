import { useCallback, useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { ColorPicker } from '../components/ColorPicker';
import { Disc } from '../components/Disc';
import { Faceplate } from '../components/Faceplate';
import { Joystick, type JoystickHandle } from '../components/Joystick';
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
  const joystick = useRef<JoystickHandle>(null);

  const drive = useCallback((x: number, y: number) => runtime.setJoystick(x, y), [runtime]);
  const release = useCallback(() => void runtime.releaseJoystick(), [runtime]);
  const setColor = useCallback((rgb: Rgb) => runtime.setMainLed(rgb), [runtime]);

  const stop = () => {
    void runtime.emergencyStop();
    // Without this, a finger still on the joystick would drive again at the next heartbeat.
    joystick.current?.cancel();
  };

  return (
    <Faceplate
      header={<DriveHeader />}
      main={size => <Joystick ref={joystick} size={size} onVector={drive} onRelease={release} />}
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
        <View style={[styles.panel, styles.lightPanel, compact && styles.panelCompact]}>
          <ColorPicker value={ledColor} onChange={setColor} />
        </View>
        <Seam />
        <View style={[styles.panel, compact && styles.panelCompact]}>
          <SpeedSwitch value={maxSpeed} compact={compact} onChange={speed => runtime.setMaxSpeed(speed)} />
        </View>
      </ScrollView>
      <Seam />
    </Faceplate>
  );
}

function DriveHeader() {
  const runtime = useRuntime();
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  const battery = useRuntimeSnapshot(snapshot => snapshot.battery);
  const power = battery && powerStatus(battery);

  return (
    <View style={styles.header}>
      <View style={styles.robot}>
        <Text accessibilityRole="header" maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.title}>
          {device?.name ?? 'BB-8'}
        </Text>
        <Text accessibilityLiveRegion="polite" maxFontSizeMultiplier={1.3} style={styles.muted}>Connected</Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Disconnect BB-8"
        onPress={() => void runtime.disconnect()}
        style={({ pressed }) => [styles.disconnect, pressed && styles.pressed]}
      >
        <Text maxFontSizeMultiplier={1.3} style={styles.disconnectText}>Disconnect</Text>
      </Pressable>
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
  robot: { flexShrink: 1 },
  title: {
    color: colors.ink, fontSize: 26, lineHeight: 32, fontWeight: '500', letterSpacing: -0.3,
    fontVariant: ['tabular-nums'],
  },
  muted: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  disconnect: {
    minWidth: touchTarget, minHeight: touchTarget, justifyContent: 'flex-end',
    marginRight: 'auto', paddingHorizontal: 12,
  },
  disconnectText: { color: colors.muted, fontSize: 14, lineHeight: 20, textDecorationLine: 'underline' },
  pressed: { opacity: 0.6 },
  battery: { alignItems: 'flex-end' },
  pill: { paddingHorizontal: 10, borderRadius: 10 },
  pillText: { fontSize: 13, lineHeight: 20, fontWeight: '500' },
});
