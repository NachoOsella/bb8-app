import type { ReactNode } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { COMPACT_HEIGHT, colors, space } from '../theme';
import { ErrorBanner } from './ErrorBanner';
import { Seam } from './Seam';

const EDGE = 20;
const GAP = 12;
const MAX_WIDTH = 480;

type Props = {
  header: ReactNode;
  children: ReactNode;
  /** The big disc on the right and the small one on the left, given their diameter. Only a sheet has none. */
  main?: (size: number) => ReactNode;
  side?: (size: number) => ReactNode;
};

/**
 * The housing both screens share. The two discs keep the same place on every screen, so Connect
 * turns into the joystick and Scan into STOP. They sit outside the flexible middle: an error,
 * large text, or a short phone takes room from the middle and never moves STOP.
 */
export function Faceplate({ header, children, main, side }: Props) {
  const window = useWindowDimensions();
  const compact = window.height < COMPACT_HEIGHT;
  const width = Math.min(window.width, MAX_WIDTH);
  const disc = discs(width, window.height, compact);

  return (
    <View style={styles.plate}>
      <View style={[styles.header, compact && styles.headerCompact]}>{header}</View>
      <Seam />
      <View style={styles.middle}>
        <ErrorBanner />
        {children}
      </View>
      {main && side && (
        <View style={[styles.discs, { width, height: disc.height }]}>
          <View style={[styles.main, { width: disc.main, height: disc.main }]}>{main(disc.main)}</View>
          <View style={[styles.side, { top: disc.sideTop, width: disc.side, height: disc.side }]}>
            {side(disc.side)}
          </View>
        </View>
      )}
    </View>
  );
}

/** Nests the small disc beside the big one, dropping it only as far as the width demands. */
function discs(width: number, height: number, compact: boolean) {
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
  header: { paddingHorizontal: space.lg, paddingVertical: space.md },
  headerCompact: { paddingVertical: 10 },
  middle: { flex: 1, overflow: 'hidden' },
  discs: { alignSelf: 'center', marginTop: space.sm, marginBottom: 12 },
  main: { position: 'absolute', top: 0, right: EDGE, borderRadius: MAX_WIDTH, backgroundColor: colors.recess },
  side: { position: 'absolute', left: EDGE },
});
