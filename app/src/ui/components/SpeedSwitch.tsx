import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';
import { Label } from './Type';

const SPEEDS = [
  { name: 'Slow', value: 50 },
  { name: 'Med', value: 85 },
  { name: 'Fast', value: 140 },
] as const;

/** The stops, slowest first, for other controls that step through them (the gamepad's D-pad). */
export const SPEED_VALUES: readonly number[] = SPEEDS.map(speed => speed.value);

type Props = { value: number; compact?: boolean; onChange: (speed: number) => void };

/** Compact three-stop speed selector. */
export function SpeedSwitch({ value, onChange }: Props) {
  return (
    <View style={styles.block}>
      <View style={styles.header}>
        <Label>Speed</Label>
      </View>
      <View accessibilityRole="radiogroup" accessibilityLabel="Max speed" style={styles.track}>
        {SPEEDS.map(speed => {
          const selected = speed.value === value;
          return (
            <Pressable
              key={speed.name}
              accessibilityRole="radio"
              accessibilityLabel={`${speed.name}, speed ${speed.value}`}
              accessibilityState={{ checked: selected }}
              onPress={() => onChange(speed.value)}
              style={({ pressed }) => [
                styles.segment,
                selected && styles.selected,
                !selected && pressed && styles.pressed,
              ]}
            >
              <Text maxFontSizeMultiplier={1.1} style={[styles.name, selected && styles.selectedText]}>{speed.name}</Text>
              <Text maxFontSizeMultiplier={1} style={[styles.value, selected && styles.selectedValue]}>{speed.value}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  block: { gap: 6, paddingHorizontal: EDGE },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  track: {
    flexDirection: 'row',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.lineDim,
    padding: 3,
    gap: 4,
  },
  segment: {
    flex: 1,
    minHeight: touchTarget - 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.xs,
    paddingHorizontal: space.sm,
  },
  selected: { backgroundColor: colors.cream },
  pressed: { backgroundColor: colors.pressed },
  name: { color: colors.text, fontFamily: fonts.medium, fontSize: 14, lineHeight: 18 },
  value: { color: colors.muted, fontFamily: fonts.regular, fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  selectedText: { color: colors.inkOnCream, fontFamily: fonts.bold },
  selectedValue: { color: colors.inkOnCream, opacity: 0.78 },
});
