import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { EDGE, space } from '../theme';

/**
 * The action row: up to three Buttons (at most one primary), or a question's two answers. Faceplate
 * draws its `actions` with it; a sheet whose row depends on its body's state (Map, Rooms) draws it at
 * the bottom of its stage, which puts it in exactly the same place. One component, so the two never
 * drift apart.
 */
export function StageActions({ children }: { children: ReactNode }) {
  return <View style={styles.row}>{children}</View>;
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: space.sm, paddingHorizontal: EDGE, paddingTop: space.md },
});
