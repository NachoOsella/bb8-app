import { StyleSheet, Text, type TextProps } from 'react-native';
import { colors, fonts } from '../theme';

type Props = TextProps & { color?: string };

/** A name printed on the panel: small, spaced capitals. Never the only place something is said. */
export function Label({ color = colors.muted, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={1.2} numberOfLines={1} {...text} style={[styles.label, { color }, style]} />;
}

/** The name of a screen or sheet. */
export function Title({ color = colors.white, style, ...text }: Props) {
  return (
    <Text
      accessibilityRole="header" maxFontSizeMultiplier={1.2} numberOfLines={1}
      {...text}
      style={[styles.title, { color }, style]}
    />
  );
}

/** Anything measured. */
export function Reading({ color = colors.cream, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={1.15} numberOfLines={1} {...text} style={[styles.reading, { color }, style]} />;
}

/** A sentence. */
export function Body({ color = colors.muted, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={1.3} {...text} style={[styles.body, { color }, style]} />;
}

const styles = StyleSheet.create({
  label: { fontFamily: fonts.medium, fontSize: 11, lineHeight: 16, letterSpacing: 1.3, textTransform: 'uppercase' },
  title: { fontFamily: fonts.medium, fontSize: 24, lineHeight: 30 },
  reading: {
    fontFamily: fonts.regular, fontSize: 28, lineHeight: 34, includeFontPadding: false, fontVariant: ['tabular-nums'],
  },
  body: { fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
});
