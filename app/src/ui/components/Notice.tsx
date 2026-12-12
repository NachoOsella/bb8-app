import { StyleSheet, View } from 'react-native';
import { colors, control, severity as SEVERITY, space, type Severity } from '../theme';
import { Button } from './Button';
import { Body, Heading, Small } from './Type';

export type NoticeAction = { label: string; onPress: () => void; accessibilityLabel?: string };

type Props = {
  severity: Severity;
  /** What happened, then what to do. No "Oops", no "Error:", no em-dash fragment. */
  text: string;
  /** A first line, only when the text needs a subject. */
  title?: string;
  /** One quiet button in the severity's color. A second action belongs in a sheet. */
  action?: NoticeAction;
  /** One line of small text, as a map toast over the canvas. */
  compact?: boolean;
};

/**
 * A banner: severity tint, colored left edge and words, never color alone. A place, not a button,
 * so its corners are square. Warnings and dangers are assertive live regions.
 */
export function Notice({ severity, text, title, action, compact }: Props) {
  const look = SEVERITY[severity];
  const urgent = severity === 'warning' || severity === 'danger';
  return (
    <View
      accessibilityLiveRegion={urgent ? 'assertive' : 'polite'}
      style={[styles.notice, compact && styles.compact, { backgroundColor: look.background, borderLeftColor: look.bar }]}
    >
      <View accessible style={styles.text}>
        {title && <Heading color={colors.textPrimary}>{title}</Heading>}
        {compact
          ? <Small color={colors.textPrimary} numberOfLines={1}>{text}</Small>
          : <Body color={colors.textPrimary} numberOfLines={4}>{text}</Body>}
      </View>
      {action && (
        <Button
          variant="quiet"
          label={action.label}
          accessibilityLabel={action.accessibilityLabel}
          color={look.action}
          onPress={action.onPress}
          style={styles.action}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  notice: {
    flexDirection: 'row', alignItems: 'center', gap: space.sm,
    borderLeftWidth: control.noticeBar, paddingLeft: space.md, paddingRight: space.sm, paddingVertical: 12,
  },
  compact: { paddingLeft: 12, paddingRight: space.sm, paddingVertical: space.sm },
  text: { flex: 1, gap: space.xs },
  action: { marginVertical: -space.sm },
});
