import { StyleSheet, View } from 'react-native';
import { colors, control, radius, space } from '../theme';
import { Button } from './Button';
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

type LineProps = {
  /** "Patrolling", "Exploring". */
  text: string;
  /** The one way out: "End patrol". */
  end?: { label: string; onPress: () => void; accessibilityLabel?: string };
  variant?: StatusVariant;
};

/** A running mode as one line with its single exit, instead of a lit key among idle ones. */
export function StatusLine({ text, end, variant = 'running' }: LineProps) {
  return (
    <View accessibilityLiveRegion="polite" style={styles.line}>
      <StatusChip variant={variant} text={text} />
      {end && <Button variant="quiet" label={end.label} accessibilityLabel={end.accessibilityLabel} onPress={end.onPress} />}
    </View>
  );
}

const styles = StyleSheet.create({
  chip: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  mark: { width: control.statusMark, height: control.statusMark },
  dot: { borderRadius: radius.round },
  tabular: { fontVariant: ['tabular-nums'] },
  line: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: control.height, gap: space.md },
});
