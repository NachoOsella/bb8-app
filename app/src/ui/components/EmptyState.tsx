import { StyleSheet, View } from 'react-native';
import { colors, EDGE, space } from '../theme';
import { Button } from './Button';
import { Body, Heading } from './Type';

type Props = {
  /** What is empty, in the person's words: "No recordings yet". */
  title: string;
  /** How to get something here. One sentence. */
  body: string;
  /** Only when the action can happen from here. */
  action?: { label: string; onPress: () => void };
};

/** Left-aligned, no illustration, no emoji. */
export function EmptyState({ title, body, action }: Props) {
  return (
    <View style={styles.empty}>
      <Heading>{title}</Heading>
      <Body color={colors.textSecondary}>{body}</Body>
      {action && <Button label={action.label} onPress={action.onPress} style={styles.action} />}
    </View>
  );
}

const styles = StyleSheet.create({
  empty: { paddingTop: space.xxl, paddingHorizontal: EDGE, gap: space.sm },
  action: { alignSelf: 'flex-start', marginTop: space.md },
});
