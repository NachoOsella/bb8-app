import { Pressable, StyleSheet, Text, View, type PressableProps } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useTap } from '../hooks/useTap';
import { colors, touchTarget } from '../theme';

type FaceProps = {
  label: string;
  /** Pushed in: the key's function is running, and pressing it again ends it. */
  latched?: boolean;
  disabled?: boolean | null;
};

type Props = FaceProps & Omit<PressableProps, 'style' | 'children'>;

/** A raised push button. Keys in a row share its width. */
export function Key({ label, latched, disabled, ...pressable }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      {...pressable}
      style={({ pressed }) => [
        styles.key, pressed && styles.pressed, latched && styles.latched, disabled && styles.disabled,
      ]}
    >
      <Label label={label} latched={latched} disabled={disabled} />
    </Pressable>
  );
}

type TapKeyProps = Omit<FaceProps, 'disabled'> & {
  accessibilityLabel?: string;
  accessibilityHint?: string;
  onPress: () => void;
};

/** A Key that also works while another finger drives. See useTap. */
export function TapKey({ label, latched, onPress, ...accessibility }: TapKeyProps) {
  const { gesture, pressed, button } = useTap(onPress);
  return (
    <GestureDetector gesture={gesture}>
      <View
        {...button}
        {...accessibility}
        accessibilityState={latched === undefined ? undefined : { selected: latched }}
        style={[styles.key, pressed && styles.pressed, latched && styles.latched]}
      >
        <Label label={label} latched={latched} />
      </View>
    </GestureDetector>
  );
}

function Label({ label, latched, disabled }: FaceProps) {
  return (
    <Text
      maxFontSizeMultiplier={1.2}
      numberOfLines={1}
      style={[styles.label, latched && styles.labelLatched, disabled && styles.labelDisabled]}
    >
      {label}
    </Text>
  );
}

const styles = StyleSheet.create({
  key: {
    flexGrow: 1, flexShrink: 1, minHeight: touchTarget, paddingHorizontal: 12, borderRadius: touchTarget / 2,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.plate, boxShadow: '0 1px 3px rgba(0, 0, 0, 0.28)',
  },
  pressed: { backgroundColor: colors.recess, boxShadow: 'none' },
  latched: { backgroundColor: colors.ink, boxShadow: 'none' },
  disabled: { backgroundColor: 'transparent', boxShadow: 'none' },
  label: { color: colors.ink, fontSize: 15, lineHeight: 20, fontWeight: '500' },
  labelLatched: { color: colors.bone },
  labelDisabled: { color: colors.muted },
});
