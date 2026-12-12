import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useTap } from '../hooks/useTap';
import { colors, control, maxFontSize, radius, type } from '../theme';

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger';

type Props = {
  /** Sentence case, a verb or a destination. No arrows or icons. */
  label: string;
  onPress: () => void;
  /**
   * primary: the one action a screen is for (at most one per screen). secondary: other actions.
   * quiet: inline actions in notices, top bars and rows. danger: only the confirming answer of a
   * destructive question.
   */
  variant?: ButtonVariant;
  /** 48 dp tall, or 56 for `large` (Connect). */
  size?: 'default' | 'large';
  /** A cream outline: the suggested next step (Aim while unaimed). At most one per screen. */
  suggested?: boolean;
  /** Read by TalkBack as selected: the button's function is running (Stop recording). No visual change. */
  selected?: boolean;
  /** Rare: prefer hiding what cannot act. Every variant but quiet then turns into a flat, hairline key. */
  disabled?: boolean;
  /** Label color, for a quiet button in a notice (the severity's color). */
  color?: string;
  /** The label is one glyph (`×`): drawn at 24 sp in a 48 dp square. Give it an accessibilityLabel. */
  glyph?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /** Layout only (flex, margins, alignSelf). */
  style?: StyleProp<ViewStyle>;
};

/**
 * The app's button. It fires through a gesture-handler tap that never cancels other touches, so it
 * works while another finger holds the joystick or pans the map (doc 09 multi-finger rule), and
 * through TalkBack's "activate". Not for long scrolling lists: scrolling does not cancel the tap,
 * so rows in a ScrollView use ListRow or ToggleRow, which are Pressables.
 */
export function Button({
  label, onPress, variant = 'secondary', size = 'default', suggested, selected, disabled, color, glyph, style, ...accessibility
}: Props) {
  const { gesture, pressed, button } = useTap(onPress, { enabled: !disabled });
  const look = LOOKS[variant];

  return (
    <GestureDetector gesture={gesture}>
      <View
        {...button}
        {...accessibility}
        accessibilityState={{ disabled: !!disabled, ...(selected !== undefined && { selected }) }}
        style={[
          styles.button,
          size === 'large' && styles.large,
          glyph && styles.glyph,
          look.face,
          pressed && !disabled && look.pressed,
          suggested && styles.suggested,
          disabled && variant !== 'quiet' && styles.disabled,
          style,
        ]}
      >
        <Text
          maxFontSizeMultiplier={maxFontSize.button}
          numberOfLines={1}
          style={[type.button, glyph && styles.glyphLabel, { color: disabled ? colors.textDisabled : color ?? look.label }]}
        >
          {label}
        </Text>
      </View>
    </GestureDetector>
  );
}

const LOOKS: Record<ButtonVariant, { face: ViewStyle; pressed: ViewStyle; label: string }> = {
  primary: {
    face: { backgroundColor: colors.cream, borderColor: colors.cream },
    pressed: { backgroundColor: colors.creamPressed, borderColor: colors.creamPressed },
    label: colors.onCream,
  },
  secondary: {
    face: { backgroundColor: colors.raised, borderColor: colors.stroke },
    pressed: { backgroundColor: colors.raisedHigh },
    label: colors.textPrimary,
  },
  quiet: {
    face: { backgroundColor: 'transparent', borderColor: 'transparent' },
    pressed: { backgroundColor: colors.raisedHigh },
    label: colors.textPrimary,
  },
  danger: {
    face: { backgroundColor: colors.dangerTint, borderColor: colors.danger },
    pressed: { backgroundColor: colors.dangerTintPressed },
    label: colors.danger,
  },
};

const styles = StyleSheet.create({
  button: {
    minHeight: control.height, minWidth: control.minWidthInRow, paddingHorizontal: control.paddingX,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderRadius: radius.control,
  },
  large: { minHeight: control.heightLarge },
  glyph: { minWidth: control.height, paddingHorizontal: 0 },
  glyphLabel: { fontSize: 24, lineHeight: 28 },
  // Two dp, with one dp less padding, so the label does not move.
  suggested: { borderWidth: 2, borderColor: colors.cream, paddingHorizontal: control.paddingX - 1 },
  // A disabled primary or danger key loses its fill too, so nothing about it says "press me".
  disabled: { backgroundColor: colors.raised, borderColor: colors.hairline, borderWidth: 1, paddingHorizontal: control.paddingX },
});
