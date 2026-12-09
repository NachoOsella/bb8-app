import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { colors, radius, space, touchTarget } from '../theme';

const SWATCHES: readonly { name: string; rgb: Rgb }[] = [
  { name: 'Orange', rgb: { r: 255, g: 80, b: 0 } },
  { name: 'Red', rgb: { r: 255, g: 0, b: 0 } },
  { name: 'Cyan', rgb: { r: 0, g: 255, b: 255 } },
  { name: 'Green', rgb: { r: 0, g: 255, b: 0 } },
  { name: 'Blue', rgb: { r: 0, g: 0, b: 255 } },
  { name: 'Purple', rgb: { r: 160, g: 0, b: 255 } },
  { name: 'White', rgb: { r: 255, g: 255, b: 255 } },
  { name: 'Off', rgb: { r: 0, g: 0, b: 0 } },
];

type Props = { value: Rgb | null; disabled: boolean; onChange: (rgb: Rgb) => void };

export function ColorPicker({ value, disabled, onChange }: Props) {
  return (
    <View accessibilityRole="radiogroup" style={[styles.grid, disabled && styles.disabled]}>
      {SWATCHES.map(({ name, rgb }) => {
        const selected = value?.r === rgb.r && value.g === rgb.g && value.b === rgb.b;
        return (
          <Pressable
            key={name}
            accessibilityRole="radio"
            accessibilityLabel={`Light color ${name}`}
            accessibilityState={{ checked: selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(rgb)}
            style={({ pressed }) => [styles.option, selected && styles.selected, pressed && styles.pressed]}
          >
            <View style={[styles.swatch, { backgroundColor: `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})` }]} />
            <Text style={[styles.name, selected && styles.selectedName]}>{name}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  disabled: { opacity: 0.4 },
  option: {
    flexBasis: '22%', flexGrow: 1, minHeight: touchTarget, paddingVertical: space.xs,
    alignItems: 'center', justifyContent: 'center', gap: space.xs,
    borderRadius: radius.control, borderWidth: 2, borderColor: 'transparent', backgroundColor: colors.raised,
  },
  selected: { borderColor: colors.accent },
  pressed: { opacity: 0.75 },
  swatch: { width: 18, height: 18, borderRadius: 9, borderWidth: 1, borderColor: colors.muted },
  name: { color: colors.muted, fontSize: 12 },
  selectedName: { color: colors.text, fontWeight: '700' },
});
