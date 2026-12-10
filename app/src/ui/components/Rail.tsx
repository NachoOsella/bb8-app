import { StyleSheet, View } from 'react-native';
import { colors } from '../theme';

const NODE = 7;

type Props = {
  color?: string;
  /** Where the line is pinned, from 0 at its left end to 1 at its right. */
  nodes?: readonly number[];
  /** The share of the line, from the left, that is lit. */
  lit?: number;
};

/** The line between two panels, pinned at its ends. */
export function Rail({ color = colors.line, nodes = [0, 1], lit }: Props) {
  return (
    <View pointerEvents="none" style={styles.rail}>
      <View style={[styles.line, { backgroundColor: color }]} />
      {lit !== undefined && <View style={[styles.line, styles.lit, { width: `${lit * 100}%` }]} />}
      <View style={styles.nodes}>
        {nodes.map(at => <View key={at} style={[styles.node, { left: `${at * 100}%` }]} />)}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  rail: { height: NODE, justifyContent: 'center' },
  line: { height: 2 },
  lit: { position: 'absolute', left: 0, backgroundColor: colors.cyan },
  nodes: { position: 'absolute', left: 0, right: NODE, top: 0, bottom: 0 },
  node: {
    position: 'absolute', width: NODE, height: NODE, borderWidth: 1.5,
    borderColor: colors.white, backgroundColor: colors.space,
  },
});
