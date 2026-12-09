import { StyleSheet, View } from 'react-native';
import { colors } from '../theme';

/** Joint between two housing panels: a shadow line over a lit edge. */
export function Seam() {
  return <View style={styles.seam} />;
}

const styles = StyleSheet.create({
  seam: { height: 2, backgroundColor: colors.seam, borderBottomWidth: 1, borderBottomColor: colors.plate },
});
