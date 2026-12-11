import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ExplorePolicy } from '../../runtime';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, fonts, touchTarget } from '../theme';
import { Label } from './Type';

/**
 * How Explore chooses where to look next: the classic way, or the experimental RL policy (doc 18 §4).
 * Shown only when both models validated and the policy passed its simulator gate. Classic is the default and the fallback.
 */
export function PolicySwitch() {
  const runtime = useRuntime();
  const policy = useRuntimeSnapshot(snapshot => snapshot.explorePolicy);
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Explore policy" style={styles.track}>
      <Option
        label="Classic" hint="Explore with the classic frontier search" value="classic" current={policy}
        onPress={() => runtime.setExplorePolicy('classic')}
      />
      <Option
        label="RL" note="Exp" hint="Experimental: a learned policy picks each exploration step"
        value="rl" current={policy} onPress={() => runtime.setExplorePolicy('rl')}
      />
    </View>
  );
}

type OptionProps = {
  label: string; note?: string; hint: string; value: ExplorePolicy; current: ExplorePolicy; onPress: () => void;
};

function Option({ label, note, hint, value, current, onPress }: OptionProps) {
  const selected = value === current;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={note ? `${label}, experimental` : label}
      accessibilityHint={hint}
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.option, selected && styles.selected, !selected && pressed && styles.pressed]}
    >
      <Text maxFontSizeMultiplier={1.1} numberOfLines={1} style={[styles.label, selected && styles.labelSelected]}>
        {label}
      </Text>
      {note && <Label color={selected ? colors.inkOnCream : colors.warning}>{note}</Label>}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  track: {
    flexDirection: 'row', flexShrink: 0, minHeight: touchTarget, padding: 3, gap: 3,
    borderWidth: 1, borderColor: colors.lineDim, backgroundColor: colors.panel,
  },
  option: { minWidth: 52, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center' },
  selected: { backgroundColor: colors.cream },
  pressed: { backgroundColor: colors.pressed },
  label: { color: colors.text, fontFamily: fonts.medium, fontSize: 14, lineHeight: 18 },
  labelSelected: { color: colors.inkOnCream, fontFamily: fonts.bold },
});
