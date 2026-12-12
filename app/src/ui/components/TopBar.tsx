import type { ReactNode } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { COMPACT_HEIGHT, control, EDGE, space, type } from '../theme';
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
  /** ONE button: MenuButton on Drive and Connect, CloseButton on a top sheet, BackButton on a child sheet. */
  trailing?: ReactNode;
  /** The gamepad indicator's slot; see StatusCluster. */
  gamepad?: ReactNode;
};

/**
 * Title, status cluster and one trailing button, on one 56 dp row (48 on a short window). The title
 * truncates first; the status never does. The title line sits at the same height on every screen:
 * a subtitle hangs under it and makes the bar taller, it never pushes the title up, and the status
 * and the trailing button stay level with the title, not with the two lines.
 */
export function TopBar({ title, size = 'title', subtitle, trailing, gamepad }: Props) {
  const short = useWindowDimensions().height < COMPACT_HEIGHT;
  const Name = size === 'heading' ? Heading : Title;
  const row = short ? control.height : control.sheetHeaderHeight;
  const line = (size === 'heading' ? type.heading : type.title).lineHeight ?? 0;
  return (
    <View style={[styles.bar, { minHeight: row }]}>
      <View style={[styles.title, { paddingTop: (row - line) / 2 }]}>
        <Name numberOfLines={1}>{title}</Name>
        {typeof subtitle === 'string' ? <Small numberOfLines={1}>{subtitle}</Small> : subtitle}
      </View>
      <View style={[styles.end, { height: row }]}>
        <StatusCluster gamepad={gamepad} />
        {trailing}
      </View>
    </View>
  );
}

/** The quiet Menu of Drive and Connect. It works while driving, like every Button. */
export function MenuButton({ onPress }: { onPress: () => void }) {
  return <Button variant="quiet" label="Menu" accessibilityLabel="Open the menu" onPress={onPress} style={styles.edge} />;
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
  bar: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md, paddingHorizontal: EDGE },
  title: { flex: 1, minWidth: 0, paddingBottom: space.xxs },
  end: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  // The quiet button's own padding would push its label off the 20 dp margin.
  edge: { marginRight: -12 },
});
