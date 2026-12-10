import { Pressable, StyleSheet, Text, View, type PressableProps } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useTap } from '../hooks/useTap';
import { colors, fonts, touchTarget } from '../theme';

type FaceProps = {
  label: string;
  /** Lit: the key's function is running, and pressing it again ends it; or it is the one to press. */
  latched?: boolean;
  disabled?: boolean | null;
};

type Props = FaceProps & Omit<PressableProps, 'style' | 'children'>;

/** Keys in a row share its width. */
export function Key({ label, latched, disabled, ...pressable }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      {...pressable}
      style={({ pressed }) => [
        styles.key, latched && styles.latched, pressed && (latched ? styles.dimmed : styles.pressed), disabled && styles.disabled,
      ]}
    >
      <Face label={label} latched={latched} disabled={disabled} />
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
        style={[styles.key, latched && styles.latched, pressed && (latched ? styles.dimmed : styles.pressed)]}
      >
        <Face label={label} latched={latched} />
      </View>
    </GestureDetector>
  );
}

function Face({ label, latched, disabled }: FaceProps) {
  return (
    <>
      {!disabled && (
        <>
          <View style={[styles.node, styles.nodeStart]} />
          <View style={[styles.node, styles.nodeEnd]} />
        </>
      )}
      <Text
        maxFontSizeMultiplier={1.2}
        numberOfLines={1}
        style={[styles.label, latched && styles.labelLatched, disabled && styles.labelDisabled]}
      >
        {label}
      </Text>
    </>
  );
}

const styles = StyleSheet.create({
  key: {
    flexGrow: 1, flexShrink: 1, minHeight: touchTarget, paddingHorizontal: 10,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1.5, borderColor: colors.line, backgroundColor: colors.panel,
  },
  pressed: { backgroundColor: colors.pressed, borderColor: colors.cream },
  latched: { backgroundColor: colors.cream, borderColor: colors.cream },
  dimmed: { opacity: 0.75 },
  disabled: { backgroundColor: 'transparent', borderColor: colors.lineDim },
  node: {
    position: 'absolute', width: 7, height: 7, borderWidth: 1.5, borderColor: colors.white, backgroundColor: colors.space,
  },
  nodeStart: { top: -4, left: -4 },
  nodeEnd: { bottom: -4, right: -4 },
  label: { color: colors.white, fontFamily: fonts.medium, fontSize: 15, lineHeight: 20 },
  labelLatched: { color: colors.inkOnCream },
  labelDisabled: { color: colors.muted },
});
