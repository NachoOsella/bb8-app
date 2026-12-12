import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, control, EDGE, maxFontSize, space, type } from '../theme';
import { Body, Small } from './Type';

type Props = {
  title: string;
  /** A second line: one fact, or a plain sentence. No "A · B" strings. */
  meta?: string;
  /** Shown at the end, in secondary text ("Calm", "3 saved"). */
  value?: string;
  /** Opens something. A row without it only shows a value and is not pressable. */
  onPress?: () => void;
  /** The `›` that says the row opens something. On by default when the row is pressable. */
  chevron?: boolean;
  /** A control at the end instead of a value (a small button, a stepper). Not with onPress. */
  trailing?: ReactNode;
  /** Title color, e.g. `colors.danger` for a destructive row. */
  color?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
};

/** One line of a sheet's list. A Pressable when it opens something: sheets scroll (doc 09). */
export function ListRow({
  title, meta, value, onPress, chevron = onPress !== undefined, trailing, color = colors.textPrimary, ...accessibility
}: Props) {
  const content = (
    <>
      <View style={styles.text}>
        <Body color={color} numberOfLines={2}>{title}</Body>
        {meta && <Small numberOfLines={2}>{meta}</Small>}
      </View>
      {value !== undefined && <Body numberOfLines={1} style={styles.value}>{value}</Body>}
      {trailing}
      {chevron && <Text maxFontSizeMultiplier={maxFontSize.body} style={styles.chevron}>{'›'}</Text>}
    </>
  );
  const rowStyle = [styles.row, !!meta && styles.twoLine];

  if (!onPress) {
    return (
      <View accessible={!trailing} accessibilityLabel={accessibility.accessibilityLabel} style={rowStyle}>
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibility.accessibilityLabel ?? (value ? `${title}, ${value}` : title)}
      accessibilityHint={accessibility.accessibilityHint}
      onPress={onPress}
      style={({ pressed }) => [rowStyle, pressed && styles.pressed]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row', alignItems: 'center', gap: space.md,
    minHeight: control.rowHeight, paddingHorizontal: EDGE, paddingVertical: space.sm,
  },
  twoLine: { minHeight: control.rowHeightTwoLine },
  pressed: { backgroundColor: colors.raisedHigh },
  text: { flex: 1, gap: space.xxs },
  value: { flexShrink: 1, textAlign: 'right' },
  chevron: { ...type.heading, color: colors.textSecondary },
});
