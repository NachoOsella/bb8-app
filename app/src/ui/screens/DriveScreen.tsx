import { useCallback, useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Button } from '../components/Button';
import { ColorPicker } from '../components/ColorPicker';
import { Joystick, type JoystickHandle } from '../components/Joystick';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, radius, space, touchTarget } from '../theme';

const SPEEDS = [
  { name: 'Slow', value: 60 },
  { name: 'Med', value: 130 },
  { name: 'Fast', value: 200 },
] as const;

export function DriveScreen({ onConnectPress }: { onConnectPress: () => void }) {
  const runtime = useRuntime();
  const disabled = useRuntimeSnapshot(snapshot => snapshot.connection.kind !== 'ready');
  const maxSpeed = useRuntimeSnapshot(snapshot => snapshot.maxSpeed);
  const ledColor = useRuntimeSnapshot(snapshot => snapshot.ledColor);
  const compact = useWindowDimensions().height < 760;
  const joystick = useRef<JoystickHandle>(null);

  const drive = useCallback((x: number, y: number) => runtime.setJoystick(x, y), [runtime]);
  const release = useCallback(() => void runtime.releaseJoystick(), [runtime]);

  const stop = () => {
    void runtime.emergencyStop();
    // Without this, a finger still on the joystick would drive again at the next heartbeat.
    joystick.current?.cancel();
  };

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        {disabled && (
          <View style={styles.notice}>
            <Text style={styles.noticeText}>Connect to start driving.</Text>
            <Button label="Connect a BB-8" primary onPress={onConnectPress} />
          </View>
        )}
        <View style={styles.joystick}>
          <Joystick
            ref={joystick}
            size={compact ? 220 : 240}
            disabled={disabled}
            onVector={drive}
            onRelease={release}
          />
        </View>
        <View style={styles.section}>
          <Text style={styles.label}>Max speed</Text>
          <View accessibilityRole="radiogroup" style={[styles.speeds, disabled && styles.disabled]}>
            {SPEEDS.map(({ name, value }) => {
              const selected = maxSpeed === value;
              return (
                <Pressable
                  key={name}
                  accessibilityRole="radio"
                  accessibilityLabel={`${name}, speed ${value}`}
                  accessibilityState={{ checked: selected, disabled }}
                  disabled={disabled}
                  onPress={() => runtime.setMaxSpeed(value)}
                  style={({ pressed }) => [styles.speed, selected && styles.speedSelected, pressed && styles.pressed]}
                >
                  <Text style={[styles.speedText, selected && styles.speedTextSelected]}>{name} {value}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
        <View style={styles.section}>
          <Text style={styles.label}>Light color</Text>
          <ColorPicker value={ledColor} disabled={disabled} onChange={rgb => void runtime.setMainLed(rgb)} />
        </View>
      </ScrollView>
      <View style={styles.stopBar}>
        {/* Raw touch start: fires on contact even while another finger holds the joystick responder,
            which blocks onPress. onPress remains for TalkBack and switch access. */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Stop BB-8"
          accessibilityState={{ disabled }}
          onTouchStart={stop}
          onPress={stop}
          style={({ pressed }) => [styles.stop, pressed && styles.stopPressed, disabled && styles.disabled]}
        >
          <Text style={styles.stopText}>STOP</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { flexGrow: 1, padding: space.md, gap: space.md },
  notice: {
    flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: space.sm,
  },
  noticeText: { color: colors.text, fontSize: 15 },
  joystick: { flexGrow: 1, alignItems: 'center', justifyContent: 'center' },
  section: { gap: space.sm },
  label: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  speeds: { flexDirection: 'row', gap: space.sm },
  speed: {
    flex: 1, minHeight: touchTarget, alignItems: 'center', justifyContent: 'center',
    borderRadius: touchTarget / 2, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.raised,
  },
  speedSelected: { borderColor: colors.accent, backgroundColor: colors.accent },
  speedText: { color: colors.text, fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  speedTextSelected: { color: colors.onAccent },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.4 },
  stopBar: { padding: space.md, borderTopWidth: 1, borderTopColor: colors.border },
  stop: {
    minHeight: 64, alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.card, backgroundColor: colors.stop,
  },
  stopPressed: { backgroundColor: colors.stopPressed },
  stopText: { color: colors.onStop, fontSize: 22, fontWeight: '800', letterSpacing: 2 },
});
