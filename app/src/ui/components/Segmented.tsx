import { StyleSheet, Text, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useTap } from '../hooks/useTap';
import { colors, control, fonts, maxFontSize, radius, space, type } from '../theme';
import { Label } from './Type';

export type SegmentOption<T> = {
  value: T;
  /** What the person chooses, in words: "Slow", not "50". */
  label: string;
  /** When the label is short for something longer ("Med" for "Medium"). */
  accessibilityLabel?: string;
};

type Props<T> = {
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Shown above the track ("Top speed") and read as the group's name. */
  label?: string;
  /** The group's spoken name when `label` is not shown. */
  accessibilityLabel?: string;
};

/**
 * A radio group drawn as one track: top speed, steer from, stats tabs. Every segment fires on a
 * gesture-handler tap, so it works with a thumb on the stick, and on TalkBack's "activate".
 */
export function Segmented<T extends string | number>({ options, value, onChange, label, accessibilityLabel }: Props<T>) {
  return (
    <View style={styles.block}>
      {label !== undefined && <Label>{label}</Label>}
      <View accessibilityRole="radiogroup" accessibilityLabel={accessibilityLabel ?? label} style={styles.track}>
        {options.map(option => (
          <Segment
            key={String(option.value)}
            option={option}
            selected={option.value === value}
            onSelect={onChange}
          />
        ))}
      </View>
    </View>
  );
}

function Segment<T>({ option, selected, onSelect }: { option: SegmentOption<T>; selected: boolean; onSelect: (value: T) => void }) {
  const { gesture, pressed, button } = useTap(() => onSelect(option.value));
  return (
    <GestureDetector gesture={gesture}>
      <View
        {...button}
        accessibilityRole="radio"
        accessibilityLabel={option.accessibilityLabel ?? option.label}
        accessibilityState={{ checked: selected }}
        style={styles.segment}
      >
        <View style={[styles.face, selected ? styles.selected : pressed && styles.pressed]}>
          <Text
            maxFontSizeMultiplier={maxFontSize.button}
            numberOfLines={1}
            style={[type.button, selected ? styles.selectedLabel : styles.label]}
          >
            {option.label}
          </Text>
        </View>
      </View>
    </GestureDetector>
  );
}

const INSET = 3;

const styles = StyleSheet.create({
  block: { gap: space.xs },
  track: {
    flexDirection: 'row', minHeight: control.height, paddingHorizontal: INSET / 2,
    backgroundColor: colors.ground, borderWidth: 1, borderColor: colors.stroke, borderRadius: radius.control,
  },
  // The whole height of the track is the target; the lit face sits inside it.
  segment: { flex: 1, paddingVertical: INSET, paddingHorizontal: INSET / 2 },
  face: {
    flex: 1, paddingHorizontal: space.sm, alignItems: 'center', justifyContent: 'center', borderRadius: radius.controlInner,
  },
  selected: { backgroundColor: colors.cream },
  pressed: { backgroundColor: colors.raisedHigh },
  label: { color: colors.textSecondary },
  selectedLabel: { color: colors.onCream, fontFamily: fonts.bold },
});
