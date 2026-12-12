import { StyleSheet, View } from 'react-native';
import type { Steering } from '../../runtime';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { EDGE, space } from '../theme';
import { ChoiceTrack, type Choice } from './ChoiceTrack';
import { Small } from './Type';

const OPTIONS: readonly Choice<Steering>[] = [
  { value: 'room', label: 'Me', accessibilityHint: 'Pushing up drives BB-8 away from you once aimed' },
  { value: 'robot', label: 'BB-8', accessibilityHint: 'Pushing up drives BB-8 the way it currently faces' },
];

/** What pushing the stick up means (ADR-023), with one line on what that is now. */
export function SteeringSwitch() {
  const runtime = useRuntime();
  const steering = useRuntimeSnapshot(snapshot => snapshot.steering);
  const aligned = useRuntimeSnapshot(snapshot => snapshot.aligned);

  return (
    <View style={styles.block}>
      <ChoiceTrack label="Steer from" options={OPTIONS} value={steering} onChange={next => runtime.setSteering(next)} />
      <Small>
        {steering === 'room'
          ? aligned
            ? 'Up always drives BB-8 away from you.'
            : 'Aim BB-8 so up drives it away from you.'
          : 'Up drives BB-8 the way it last faced.'}
      </Small>
    </View>
  );
}

const styles = StyleSheet.create({
  block: { paddingHorizontal: EDGE, gap: space.sm },
});
