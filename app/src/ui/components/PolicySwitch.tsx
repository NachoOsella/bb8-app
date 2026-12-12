import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ExplorePolicy } from '../../runtime';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, fonts, maxFontSize, radius, space, type } from '../theme';

const OPTIONS: readonly { value: ExplorePolicy; label: string; hint: string }[] = [
  { value: 'classic', label: 'Classic', hint: 'Explore with the classic frontier search' },
  { value: 'rl', label: 'RL, experimental', hint: 'A learned policy picks each exploration step' },
];

/**
 * How Explore chooses where to look next: the classic way, or the experimental RL policy (doc 18 §4),
 * drawn like the app's segmented control. Map options shows it only when both models validated and the
 * policy passed its simulator gate (`rlAvailable`). Classic is the default and the fallback. Pressables,
 * because it lives in the options panel's scroll.
 */
export function PolicySwitch() {
  const runtime = useRuntime();
  const policy = useRuntimeSnapshot(snapshot => snapshot.explorePolicy);
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Explore with" style={styles.track}>
      {OPTIONS.map(option => {
        const selected = option.value === policy;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityHint={option.hint}
            accessibilityState={{ checked: selected }}
            onPress={() => runtime.setExplorePolicy(option.value)}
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
  );
}

const INSET = 3;

const styles = StyleSheet.create({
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
