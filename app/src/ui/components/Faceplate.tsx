import type { ReactNode } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { COMPACT_HEIGHT, EDGE } from '../theme';
import { ErrorBanner } from './ErrorBanner';
import { Rail } from './Rail';

const GAP = 12;
const MAX_WIDTH = 480;

type Props = {
  header: ReactNode;
  children: ReactNode;
  /** The big control on the right and the small one on the left, given their size. Only a sheet has none. */
  main?: (size: number) => ReactNode;
  side?: (size: number) => ReactNode;
  /** Beside the big control's upper left, above the small one. */
  corner?: ReactNode;
};

/**
 * The panel every screen shares. The two controls keep the same place on every screen, so Connect
 * turns into the joystick and Scan into STOP. They sit outside the flexible middle: an error,
 * large text, or a short phone takes room from the middle and never moves STOP.
 */
export function Faceplate({ header, children, main, side, corner }: Props) {
  const window = useWindowDimensions();
  const compact = window.height < COMPACT_HEIGHT;
  const width = Math.min(window.width, MAX_WIDTH);
  const layout = place(width, window.height, compact);

  return (
    <View style={styles.plate}>
      <View style={[styles.header, compact && styles.headerCompact]}>{header}</View>
      <View style={styles.rail}><Rail lit={0.62} nodes={[0, 0.62, 1]} /></View>
      <View style={styles.middle}>
        <ErrorBanner />
        {children}
      </View>
      {main && side && (
        <View style={[styles.controls, { width, height: layout.height }]}>
          {corner && <View style={styles.corner}>{corner}</View>}
          <View style={[styles.main, { width: layout.main, height: layout.main }]}>{main(layout.main)}</View>
          <View style={[styles.side, { top: layout.sideTop, width: layout.side, height: layout.side }]}>
            {side(layout.side)}
          </View>
        </View>
      )}
    </View>
  );
}

/** Nests the small control beside the big one, dropping it only as far as the width demands. */
function place(width: number, height: number, compact: boolean) {
  const main = Math.round(Math.max(180, Math.min(264, width * 0.66, height * 0.31)));
  const side = compact ? 92 : 100;
  const across = width - 2 * EDGE - (main + side) / 2;
  const apart = (main + side) / 2 + GAP;
  const drop = Math.max((main - side) / 2, Math.sqrt(Math.max(0, apart ** 2 - across ** 2)));
  const sideTop = (main - side) / 2 + drop;
  return { main, side, sideTop, height: sideTop + side };
}

const styles = StyleSheet.create({
  plate: { flex: 1 },
  header: { paddingHorizontal: EDGE, paddingVertical: 10 },
  headerCompact: { paddingVertical: 6 },
  rail: { paddingHorizontal: EDGE },
  middle: { flex: 1, overflow: 'hidden' },
  controls: { alignSelf: 'center', marginTop: 10, marginBottom: 12 },
  corner: { position: 'absolute', top: 0, left: EDGE },
  main: { position: 'absolute', top: 0, right: EDGE },
  side: { position: 'absolute', left: EDGE },
});
