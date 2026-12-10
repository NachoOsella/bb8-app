import { StyleSheet, View } from 'react-native';
import { colors } from '../theme';

/** Diameter of the cap, as a share of the well it sits in. */
export const CAP = 0.39;
/** Diameter of the cap's orange ring, as a share of the cap. */
export const CAP_RING = 0.7;

export function Cap({ size }: { size: number }) {
  const ring = size * CAP_RING;
  return (
    <View style={[styles.cap, { width: size, height: size, borderRadius: size / 2 }]}>
      <View style={[styles.ring, { width: ring, height: ring, borderRadius: ring / 2 }]} />
    </View>
  );
}

const styles = StyleSheet.create({
  cap: {
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.bone, boxShadow: '0 8px 16px rgba(0, 0, 0, 0.5)',
  },
  ring: { borderWidth: 6, borderColor: colors.orange },
});
