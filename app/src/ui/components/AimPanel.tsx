import { StyleSheet, View } from 'react-native';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, space } from '../theme';
import { Body, Display, Label } from './Type';

/** The instruction's first line is always shown; the second only with this much room, in dp. */
const ROOM_FOR_SECOND_LINE = 200;

/**
 * Aiming, in the stage: what to do with the dial, then the heading it sets. Cancel and Set forward
 * are the action row's; the aim dial is in the deck.
 */
export function AimPanel({ room }: { room: number }) {
  return (
    <View style={styles.panel}>
      <View style={styles.text}>
        <Body accessibilityLiveRegion="polite" color={colors.textPrimary} style={styles.instruction}>
          Turn the dial until BB-8's blue light points at you, as drawn below.
        </Body>
        {room >= ROOM_FOR_SECOND_LINE && <Body>Then pushing the stick up sends it away from you.</Body>}
      </View>
      <Heading />
    </View>
  );
}

/** On its own so a turning dial re-renders this readout and nothing else. */
function Heading() {
  const degrees = useRuntimeSnapshot(snapshot => snapshot.aimHeadingDeg);
  return (
    <View accessible accessibilityLabel={`Heading ${degrees} degrees`} accessibilityLiveRegion="polite" style={styles.heading}>
      <Display>{degrees}°</Display>
      <Label>Heading</Label>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: space.lg },
  text: { gap: space.sm },
  instruction: { fontSize: 17, lineHeight: 24 },
  heading: { gap: space.xs },
});
