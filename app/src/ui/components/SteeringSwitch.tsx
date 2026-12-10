import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { Steering } from '../../runtime';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, fonts, touchTarget } from '../theme';
import { Label } from './Type';

/** What pushing the stick up means. */
export function SteeringSwitch() {
  const runtime = useRuntime();
  const steering = useRuntimeSnapshot(snapshot => snapshot.steering);
  const aligned = useRuntimeSnapshot(snapshot => snapshot.aligned);

  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Steer from">
      <Label style={styles.title}>Steer from</Label>
      <Option
        label="BB-8" hint="Pushing up drives it the way it faces" value="robot" current={steering}
        onPress={() => runtime.setSteering('robot')}
      />
      <Option
        label="Me" hint="Pushing up drives it away from you. Asks you to aim BB-8 first." value="room" current={steering}
        // "Me" means nothing until the app knows which way that is; aiming then switches to it.
        onPress={() => (aligned ? runtime.setSteering('room') : void runtime.beginAim())}
      />
    </View>
  );
}

type OptionProps = { label: string; hint: string; value: Steering; current: Steering; onPress: () => void };

function Option({ label, hint, value, current, onPress }: OptionProps) {
  const selected = value === current;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.option, pressed && styles.pressed]}
    >
      <View style={[styles.node, selected && styles.nodeSelected]} />
      <Text maxFontSizeMultiplier={1.1} style={[styles.label, selected && styles.labelSelected]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  title: { marginBottom: -4 },
  // Two 48 dp targets in 80 dp: they overlap only where nothing is drawn.
  option: { minHeight: touchTarget, marginBottom: -12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  pressed: { opacity: 0.6 },
  node: { width: 11, height: 11, borderWidth: 1.5, borderColor: colors.line, backgroundColor: colors.space },
  nodeSelected: { borderColor: colors.cream, backgroundColor: colors.cream },
  label: { color: colors.muted, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  labelSelected: { color: colors.white },
});
