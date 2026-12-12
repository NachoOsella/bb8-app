import { Pressable, StyleSheet, View } from 'react-native';
import { colors, control, EDGE, radius, space } from '../theme';
import { Body, Small } from './Type';

type Props = {
  title: string;
  /** What changes in the world, not how it works. Two lines at most. */
  description?: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
};

/**
 * A setting that is on or off: the whole row is the target. A Pressable, because these live in
 * scrolling sheets, where scrolling must cancel a press (doc 09 multi-finger rule).
 */
export function ToggleRow({ title, description, value, onChange, disabled }: Props) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={title}
      accessibilityHint={description}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={({ pressed }) => [styles.row, !!description && styles.twoLine, pressed && styles.pressed]}
    >
      <View style={styles.text}>
        <Body color={disabled ? colors.textDisabled : colors.textPrimary}>{title}</Body>
        {description && <Small numberOfLines={2}>{description}</Small>}
      </View>
      <Switch on={value} disabled={disabled} />
    </Pressable>
  );
}

/** Position and fill both change, so the state never rests on color alone. */
export function Switch({ on, disabled }: { on: boolean; disabled?: boolean }) {
  return (
    <View style={[styles.track, on && styles.trackOn, disabled && styles.trackDisabled]}>
      <View style={[styles.knob, on && styles.knobOn, disabled && styles.knobDisabled]} />
    </View>
  );
}

const KNOB_INSET = (control.switchHeight - control.switchKnob) / 2 - 1;

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row', alignItems: 'center', gap: space.md,
    minHeight: control.rowHeight, paddingHorizontal: EDGE, paddingVertical: 12,
  },
  twoLine: { minHeight: control.rowHeightTwoLine },
  pressed: { backgroundColor: colors.raisedHigh },
  text: { flex: 1, gap: space.xxs },
  track: {
    width: control.switchWidth, height: control.switchHeight, justifyContent: 'center',
    borderRadius: radius.control, borderWidth: 1, borderColor: colors.stroke, backgroundColor: colors.ground,
  },
  trackOn: { borderColor: colors.cream, backgroundColor: colors.cream },
  trackDisabled: { borderColor: colors.hairline },
  knob: {
    width: control.switchKnob, height: control.switchKnob, marginLeft: KNOB_INSET,
    borderRadius: radius.controlInner, backgroundColor: colors.stroke,
  },
  knobOn: { marginLeft: control.switchWidth - control.switchKnob - KNOB_INSET - 2, backgroundColor: colors.onCream },
  knobDisabled: { backgroundColor: colors.hairline },
});
