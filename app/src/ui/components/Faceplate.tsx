import type { ReactNode } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { deckLayout, type DialSize } from '../deck';
import { COMPACT_HEIGHT, controls, EDGE, grid, space } from '../theme';
import { NoticeSlot } from './NoticeSlot';
import { StopButton } from './StopButton';

/** The deck while connected: STOP at the bottom-left, the dial at the right. */
export type DriveDeck = {
  /**
   * The joystick or the aim dial, drawn at `size`. Return the same component for both dial sizes:
   * the deck keeps it mounted at the same place in the tree, because unmounting it stops BB-8 and
   * ends Patrol. It must handle a new `size` without remounting (Joystick and AimDial do).
   */
  main: (size: number) => ReactNode;
  /** `full` on Drive, `compact` while a sheet is open. */
  dial: DialSize;
  /** Must be stable. STOP fires it on touch-down and on TalkBack's activate. */
  onStop: () => void;
};

/** The deck's place without a robot (Connect): its own controls, at the bottom of the screen. */
export type DockDeck = { dock: ReactNode };

type Props = {
  /** A TopBar. */
  topBar: ReactNode;
  /** The screen's own hint or toast, shown in the notice slot when no global banner is up. */
  hint?: ReactNode;
  /** The stage: whatever the screen is about. It takes the room left and clips; scroll inside it. */
  children: ReactNode;
  /** The action row: up to three Buttons (at most one primary), or a question's two answers. */
  actions?: ReactNode;
  /** Omitted only by a sheet without a robot, which then fills the screen. */
  deck?: DriveDeck | DockDeck;
};

/**
 * The skeleton every screen shares, top to bottom: top bar, notice slot, stage, action row, deck.
 * STOP keeps the same place and size on every connected screen. The deck sits outside the
 * flexible stage, so a banner, large text or a short phone takes room from the stage, never from
 * STOP or the dial.
 */
export function Faceplate({ topBar, hint, children, actions, deck }: Props) {
  const window = useWindowDimensions();
  const short = window.height < COMPACT_HEIGHT;
  const width = Math.min(window.width, grid.maxWidth);

  return (
    <View style={styles.plate}>
      {topBar}
      <NoticeSlot fallback={hint} />
      <View style={styles.stage}>{children}</View>
      {actions && <View style={styles.actions}>{actions}</View>}
      {deck && ('dock' in deck
        ? <View style={[styles.dock, short && styles.deckShort]}>{deck.dock}</View>
        : <Deck deck={deck} width={width} height={window.height} short={short} />)}
    </View>
  );
}

function Deck({ deck, width, height, short }: { deck: DriveDeck; width: number; height: number; short: boolean }) {
  const layout = deckLayout(width, height, deck.dial);
  return (
    <View style={[styles.deck, short && styles.deckShort, { height: layout.height }]}>
      {/* The dial first, STOP over it: their boxes may touch, and a touch there belongs to STOP. */}
      <View style={[styles.dial, { bottom: layout.raise, width: layout.dial, height: layout.dial }]}>
        {deck.main(layout.dial)}
      </View>
      <View style={styles.stop}>
        <StopButton size={layout.stop} onStop={deck.onStop} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  plate: { flex: 1, width: '100%', maxWidth: grid.maxWidth, alignSelf: 'center' },
  stage: { flex: 1, overflow: 'hidden' },
  actions: { flexDirection: 'row', gap: space.sm, paddingHorizontal: EDGE, paddingTop: space.md },
  deck: { marginTop: controls.above, marginBottom: controls.below },
  deckShort: { marginTop: space.md },
  dock: { paddingHorizontal: EDGE, marginTop: controls.above, marginBottom: controls.below },
  dial: { position: 'absolute', right: EDGE },
  stop: { position: 'absolute', left: EDGE, bottom: 0 },
});
