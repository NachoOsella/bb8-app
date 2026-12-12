import { StyleSheet, View } from 'react-native';
import { colors, control, radius, space } from '../theme';
import { Label } from './Type';

export type StatusVariant = 'ok' | 'warning' | 'danger' | 'neutral' | 'recording' | 'running';

const LOOK: Record<StatusVariant, { mark: string; text: string; square?: boolean }> = {
  ok: { mark: colors.cyan, text: colors.cyan },
  warning: { mark: colors.warning, text: colors.warning },
  danger: { mark: colors.danger, text: colors.danger },
  neutral: { mark: colors.textSecondary, text: colors.textSecondary },
  recording: { mark: colors.stop, text: colors.textPrimary },
  running: { mark: colors.cream, text: colors.cream, square: true },
};

type ChipProps = { variant: StatusVariant; text: string; accessibilityLabel?: string };

/** Information only, never pressable: a dot (a square for a running mode) and a word, both colored. */
export function StatusChip({ variant, text, accessibilityLabel }: ChipProps) {
  const look = LOOK[variant];
  return (
    <View accessible accessibilityLabel={accessibilityLabel ?? text} style={styles.chip}>
      <View style={[styles.mark, { backgroundColor: look.mark }, !look.square && styles.dot]} />
      <Label color={look.text} style={styles.tabular}>{text}</Label>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  mark: { width: control.statusMark, height: control.statusMark },
  dot: { borderRadius: radius.round },
  tabular: { fontVariant: ['tabular-nums'] },
});
