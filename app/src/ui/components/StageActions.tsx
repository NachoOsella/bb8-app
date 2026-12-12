import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { EDGE, space } from '../theme';

/**
 * A sheet's action row, drawn at the bottom of its stage, exactly where Faceplate's `actions` row
 * sits on Drive: up to three Buttons (at most one primary), or a question's two answers. Sheets
 * draw their own because a sheet's body is the stage (`SheetBody`); the deck below never moves.
 */
export function StageActions({ children }: { children: ReactNode }) {
  return <View style={styles.row}>{children}</View>;
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: space.sm, paddingHorizontal: EDGE, paddingTop: space.md },
});
