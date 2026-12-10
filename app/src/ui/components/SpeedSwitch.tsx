import { useEffect, useState } from 'react';
import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';
import { prefersReducedMotion } from '../hooks/reducedMotion';
import { colors, space } from '../theme';

const SPEEDS = [
  { name: 'Slow', value: 70 },
  { name: 'Med', value: 130 },
  { name: 'Fast', value: 210 },
] as const;
const STEP = 56;
const INSET = 4;

type Props = { value: number; compact: boolean; onChange: (speed: number) => void };

export function SpeedSwitch({ value, compact, onChange }: Props) {
  const index = SPEEDS.findIndex(speed => speed.value === value);
  const [position] = useState(() => new Animated.Value(Math.max(0, index) * STEP));

  useEffect(() => {
    const toValue = Math.max(0, index) * STEP;
    if (prefersReducedMotion()) {
      position.setValue(toValue);
      return;
    }
    const slide = Animated.spring(position, { toValue, bounciness: 0, speed: 24, useNativeDriver: true });
    slide.start();
    return () => slide.stop();
  }, [index, position]);

  return (
    <View style={styles.row}>
      <View>
        <Text style={styles.label}>Max speed</Text>
        <Text maxFontSizeMultiplier={1} style={[styles.value, compact && styles.valueCompact]}>{value}</Text>
      </View>
      <View accessibilityRole="radiogroup" style={styles.switch}>
        <View pointerEvents="none" style={styles.track}>
          {SPEEDS.map(({ name }) => <View key={name} style={styles.notchArea}><View style={styles.notch} /></View>)}
          {index >= 0 && (
            <Animated.View style={[styles.knob, { transform: [{ translateX: position }] }]}>
              <View style={styles.grip} />
            </Animated.View>
          )}
        </View>
        {SPEEDS.map(speed => {
          const selected = speed.value === value;
          return (
            <Pressable
              key={speed.name}
              accessibilityRole="radio"
              accessibilityLabel={`${speed.name}, speed ${speed.value}`}
              accessibilityState={{ checked: selected }}
              onPress={() => onChange(speed.value)}
              style={styles.detent}
            >
              <Text maxFontSizeMultiplier={1.2} style={[styles.name, selected && styles.nameSelected]}>
                {speed.name}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: space.lg },
  label: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  value: {
    color: colors.ink, fontSize: 60, lineHeight: 64, letterSpacing: -2, marginLeft: -3,
    includeFontPadding: false, fontVariant: ['tabular-nums'],
  },
  valueCompact: { fontSize: 48, lineHeight: 52 },
  switch: { flexDirection: 'row' },
  track: {
    position: 'absolute', top: 0, left: 0, flexDirection: 'row', height: STEP, borderRadius: STEP / 2,
    backgroundColor: colors.recess, boxShadow: 'inset 0 2px 4px rgba(0, 0, 0, 0.15)',
  },
  knob: {
    position: 'absolute', top: INSET, left: INSET, width: STEP - 2 * INSET, height: STEP - 2 * INSET,
    borderRadius: STEP / 2, alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.plate, boxShadow: '0 2px 5px rgba(0, 0, 0, 0.28)',
  },
  grip: { width: 3, height: 18, borderRadius: 2, backgroundColor: colors.ink },
  detent: { width: STEP, paddingTop: STEP, alignItems: 'center' },
  notchArea: { width: STEP, height: STEP, alignItems: 'center', justifyContent: 'center' },
  notch: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.faint },
  name: { marginTop: space.xs, color: colors.muted, fontSize: 14, lineHeight: 20 },
  nameSelected: { color: colors.ink, fontWeight: '500' },
});
