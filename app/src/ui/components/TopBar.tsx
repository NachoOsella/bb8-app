import type { ReactNode } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { COMPACT_HEIGHT, control, EDGE, space } from '../theme';
import { Button } from './Button';
import { StatusCluster } from './StatusCluster';
import { Heading, Small, Title } from './Type';

type Props = {
  /** The robot's name on Drive, the sheet's title on a sheet, "Find your BB-8" on Connect. */
  title: string;
  /** `heading` (17) for the robot's name on Drive; `title` (22) everywhere else. */
  size?: 'title' | 'heading';
  /** One line the person should know now. A string, or a node for a live readout. */
  subtitle?: ReactNode;
  /** ONE button: Menu on Drive and Connect, CloseButton on a top sheet, BackButton on a child sheet. */
  trailing?: ReactNode;
  /** The gamepad indicator's slot; see StatusCluster. */
  gamepad?: ReactNode;
};

/**
 * Title, status cluster and one trailing button, on one 56 dp row (48 on a short window). The title
 * truncates first; the status never does.
 */
export function TopBar({ title, size = 'title', subtitle, trailing, gamepad }: Props) {
  const short = useWindowDimensions().height < COMPACT_HEIGHT;
  const Name = size === 'heading' ? Heading : Title;
  return (
    <View style={[styles.bar, short && styles.short]}>
      <View style={styles.title}>
        <Name numberOfLines={1}>{title}</Name>
        {typeof subtitle === 'string' ? <Small numberOfLines={1}>{subtitle}</Small> : subtitle}
      </View>
      <StatusCluster gamepad={gamepad} />
      {trailing}
    </View>
  );
}

/** The `×` of a top-level sheet. */
export function CloseButton({ title, onPress }: { title: string; onPress: () => void }) {
  return <Button variant="quiet" glyph label={'×'} accessibilityLabel={`Close ${title}`} onPress={onPress} style={styles.edge} />;
}

/** `‹ Map`: a sheet opened from another goes back to it. */
export function BackButton({ to, onPress }: { to: string; onPress: () => void }) {
  return (
    <Button variant="quiet" label={`‹ ${to}`} accessibilityLabel={`Back to ${to}`} onPress={onPress} style={styles.edge} />
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row', alignItems: 'center', gap: space.md,
    minHeight: control.sheetHeaderHeight, paddingHorizontal: EDGE, paddingVertical: space.xs,
  },
  short: { minHeight: control.height },
  title: { flex: 1, minWidth: 0 },
  // The quiet button's own padding would push its label off the 20 dp margin.
  edge: { marginRight: -12 },
});
