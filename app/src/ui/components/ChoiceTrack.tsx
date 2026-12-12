import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, control, fonts, maxFontSize, radius, space, type } from '../theme';
import { Label } from './Type';

export type Choice<T> = { value: T; label: string; accessibilityLabel?: string; accessibilityHint?: string };

type Props<T> = {
  options: readonly Choice<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Shown above the track and read as the group's name ("Steer from"). */
  label: string;
};

/**
 * `Segmented`'s look for a scrolling sheet. Its segments are Pressables, so starting a scroll on the
 * track never picks a segment (a gesture-handler tap would). Nothing here is used while driving.
 */
export function ChoiceTrack<T extends string | number>({ options, value, onChange, label }: Props<T>) {
  return (
    <View style={styles.block}>
      <Label>{label}</Label>
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.track}>
        {options.map(option => {
          const selected = option.value === value;
          return (
            <Pressable
              key={String(option.value)}
              accessibilityRole="radio"
              accessibilityLabel={option.accessibilityLabel ?? option.label}
              accessibilityHint={option.accessibilityHint}
              accessibilityState={{ checked: selected }}
              onPress={() => onChange(option.value)}
              style={styles.segment}
            >
              {({ pressed }) => (
                <View style={[styles.face, selected ? styles.selected : pressed && styles.pressed]}>
                  <Text
                    maxFontSizeMultiplier={maxFontSize.button}
                    numberOfLines={1}
                    style={[type.button, selected ? styles.selectedLabel : styles.label]}
                  >
                    {option.label}
                  </Text>
                </View>
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const INSET = 3;

const styles = StyleSheet.create({
  block: { gap: space.xs },
  track: {
    flexDirection: 'row', minHeight: control.height, paddingHorizontal: INSET / 2,
    backgroundColor: colors.ground, borderWidth: 1, borderColor: colors.stroke, borderRadius: radius.control,
  },
  segment: { flex: 1, paddingVertical: INSET, paddingHorizontal: INSET / 2 },
  face: {
    flex: 1, paddingHorizontal: space.sm, alignItems: 'center', justifyContent: 'center', borderRadius: radius.controlInner,
  },
  selected: { backgroundColor: colors.cream },
  pressed: { backgroundColor: colors.raisedHigh },
  label: { color: colors.textSecondary },
  selectedLabel: { color: colors.onCream, fontFamily: fonts.bold },
});
