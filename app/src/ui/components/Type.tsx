import { Text, type TextProps } from 'react-native';
import { colors, maxFontSize, type } from '../theme';

type Props = TextProps & { color?: string };

// The type scale (theme `type`): Exo 2 only, sentence case, caps only for STOP. Each style carries its
// own `maxFontSizeMultiplier`, so a layout only has to survive the scale listed there.

/** The one main reading on a screen (Drive's speed). Tabular figures. */
export function Display({ color = colors.cream, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={maxFontSize.display} numberOfLines={1} {...text} style={[type.display, { color }, style]} />;
}

/** Anything measured: secondary readings, stats. Tabular figures. */
export function Reading({ color = colors.cream, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={maxFontSize.reading} numberOfLines={1} {...text} style={[type.reading, { color }, style]} />;
}

/** The name of a screen or sheet. */
export function Title({ color = colors.textPrimary, style, ...text }: Props) {
  return (
    <Text
      accessibilityRole="header" maxFontSizeMultiplier={maxFontSize.title} numberOfLines={1}
      {...text}
      style={[type.title, { color }, style]}
    />
  );
}

/** A section heading inside a sheet, an empty state's heading, the robot's name in the top bar. */
export function Heading({ color = colors.textPrimary, style, ...text }: Props) {
  return (
    <Text
      accessibilityRole="header" maxFontSizeMultiplier={maxFontSize.heading}
      {...text}
      style={[type.heading, { color }, style]}
    />
  );
}

/** A sentence. Secondary by default; pass `color={colors.textPrimary}` for text a person acts on. */
export function Body({ color = colors.textSecondary, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={maxFontSize.body} {...text} style={[type.body, tabular, { color }, style]} />;
}

/** The name of a value, under it, in sentence case. One line. */
export function Label({ color = colors.textSecondary, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={maxFontSize.label} numberOfLines={1} {...text} style={[type.label, { color }, style]} />;
}

/** Row descriptions and meta lines. */
export function Small({ color = colors.textSecondary, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={maxFontSize.small} {...text} style={[type.small, { color }, style]} />;
}

/** Units beside readings, timestamps. Nothing is smaller. */
export function Caption({ color = colors.textSecondary, style, ...text }: Props) {
  return <Text maxFontSizeMultiplier={maxFontSize.caption} {...text} style={[type.caption, { color }, style]} />;
}

const tabular = { fontVariant: ['tabular-nums'] } as const;
