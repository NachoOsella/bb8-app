import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, EDGE, fonts } from '../theme';
import { Hex } from './Hex';
import { Label } from './Type';

// Doc 06. The runtime starts at Slow.
const SPEEDS = [
  { name: 'Slow', value: 50 },
  { name: 'Med', value: 85 },
  { name: 'Fast', value: 140 },
] as const;

type Props = { value: number; compact: boolean; onChange: (speed: number) => void };

export function SpeedSwitch({ value, compact, onChange }: Props) {
  const size = compact ? 46 : 52;

  return (
    <View style={styles.row}>
      <Text maxFontSizeMultiplier={1.2} style={styles.title}>Max speed</Text>
      <View accessibilityRole="radiogroup" style={styles.switch}>
        <View pointerEvents="none" style={[styles.line, { top: size / 2 - 1 }]} />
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
              {({ pressed }) => (
                <>
                  <Hex
                    size={size}
                    fill={selected ? colors.cream : pressed ? colors.pressed : colors.space}
                    stroke={selected ? colors.cream : colors.line}
                  >
                    <Text maxFontSizeMultiplier={1} style={[styles.value, selected && styles.valueSelected]}>{speed.value}</Text>
                  </Hex>
                  <Label color={selected ? colors.cream : colors.muted}>{speed.name}</Label>
                </>
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: EDGE },
  title: { flexShrink: 1, color: colors.white, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  switch: { flexDirection: 'row' },
  line: { position: 'absolute', left: 34, right: 34, height: 2, backgroundColor: colors.line },
  detent: { minWidth: 72, alignItems: 'center', gap: 3 },
  value: { color: colors.text, fontFamily: fonts.medium, fontSize: 15, lineHeight: 20, fontVariant: ['tabular-nums'] },
  valueSelected: { color: colors.inkOnCream },
});
