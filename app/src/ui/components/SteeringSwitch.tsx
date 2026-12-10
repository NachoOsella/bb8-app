import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { Steering } from '../../runtime';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, fonts, space, touchTarget } from '../theme';
import { Body, Label } from './Type';

/** What pushing the stick up means. */
export function SteeringSwitch() {
  const runtime = useRuntime();
  const steering = useRuntimeSnapshot(snapshot => snapshot.steering);
  const aligned = useRuntimeSnapshot(snapshot => snapshot.aligned);

  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Steer from" style={styles.group}>
      <Label>Steer from</Label>
      <View style={styles.track}>
        <Option
          label="Me"
          hint="Pushing up drives BB-8 away from you once aimed"
          value="room"
          current={steering}
          onPress={() => runtime.setSteering('room')}
        />
        <Option
          label="BB-8"
          hint="Pushing up drives BB-8 the way it currently faces"
          value="robot"
          current={steering}
          onPress={() => runtime.setSteering('robot')}
        />
      </View>
      <Body>
        {steering === 'room'
          ? aligned
            ? 'Up always drives BB-8 away from you.'
            : 'Aim BB-8 so up drives it away from you.'
          : 'Up drives BB-8 the way it last faced.'}
      </Body>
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
      style={({ pressed }) => [
        styles.option,
        selected && styles.selected,
        !selected && pressed && styles.pressed,
      ]}
    >
      <Text maxFontSizeMultiplier={1.1} style={[styles.label, selected && styles.labelSelected]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  group: { gap: space.sm },
  track: {
    flexDirection: 'row',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.lineDim,
    padding: 3,
    gap: 4,
  },
  option: {
    flex: 1,
    minHeight: touchTarget - 6,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space.md,
  },
  selected: { backgroundColor: colors.cream },
  pressed: { backgroundColor: colors.pressed },
  label: { color: colors.text, fontFamily: fonts.medium, fontSize: 15, lineHeight: 20 },
  labelSelected: { color: colors.inkOnCream, fontFamily: fonts.bold },
});
