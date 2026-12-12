import { StyleSheet, Text, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useTap } from '../hooks/useTap';
import { colors, control, maxFontSize, radius, type } from '../theme';

type Props = {
  following: boolean;
  onFollow: () => void;
  onFit: () => void;
  onMore: () => void;
};

/**
 * Follow, Fit and More: one small stack at the canvas's top right, so the camera controls read as
 * one tool and leave the map its width. Each is a 48 dp gesture-handler tap, usable while another
 * finger drives (doc 09 multi-finger rule). Follow is lit (cream mark and label) while following.
 */
export function MapButtons({ following, onFollow, onFit, onMore }: Props) {
  return (
    <View style={styles.stack}>
      <MapButton
        label="Follow" lit={following} onPress={onFollow}
        accessibilityLabel="Follow BB-8" accessibilityState={{ checked: following }} role="switch"
      />
      <View style={styles.rule} />
      <MapButton label="Fit" accessibilityLabel="Show the whole map" onPress={onFit} />
      <View style={styles.rule} />
      <MapButton label="More" accessibilityLabel="Map options" onPress={onMore} />
    </View>
  );
}

type ButtonProps = {
  label: string;
  onPress: () => void;
  lit?: boolean;
  accessibilityLabel: string;
  accessibilityState?: { checked: boolean };
  role?: 'switch';
};

function MapButton({ label, onPress, lit, accessibilityLabel, accessibilityState, role }: ButtonProps) {
  const { gesture, pressed, button } = useTap(onPress);
  return (
    <GestureDetector gesture={gesture}>
      <View
        {...button}
        {...(role && { accessibilityRole: role })}
        accessibilityLabel={accessibilityLabel}
        accessibilityState={accessibilityState}
        style={[styles.button, pressed && styles.pressed]}
      >
        {lit && <View style={styles.mark} />}
        <Text maxFontSizeMultiplier={maxFontSize.label} numberOfLines={1} style={[type.label, { color: lit ? colors.cream : colors.textPrimary }]}>
          {label}
        </Text>
      </View>
    </GestureDetector>
  );
}

const WIDTH = 72;

const styles = StyleSheet.create({
  stack: {
    width: WIDTH, borderRadius: radius.control, borderWidth: 1, borderColor: colors.stroke,
    backgroundColor: colors.raised, overflow: 'hidden',
  },
  button: {
    height: control.height, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
  },
  pressed: { backgroundColor: colors.raisedHigh },
  mark: { width: 6, height: 6, backgroundColor: colors.cream },
  rule: { height: 1, marginHorizontal: 10, backgroundColor: colors.hairline },
});

export const MAP_BUTTONS_WIDTH = WIDTH;
