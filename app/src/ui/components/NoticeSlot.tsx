import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { autonomyNoticeId, noticeCandidates, pickNotice, type GlobalNotice, type NoticeReturns } from '../notices';
import { EDGE, space } from '../theme';
import { Notice } from './Notice';

type Dismissed = ReadonlyMap<string, NoticeReturns>;
type Store = { dismissed: Dismissed; dismiss: (notice: Pick<GlobalNotice, 'id' | 'returns'>) => void };

const NoticeContext = createContext<Store | null>(null);

/** Older event ids than this many are forgotten; their events are long gone from the snapshot. */
const KEEP_EVENTS = 64;

/**
 * Holds what the driver dismissed, above every screen, so a banner dismissed on the Map stays
 * dismissed on Drive and after the connection screen comes and goes. Mount once, in AppShell.
 */
export function NoticeProvider({ children }: { children: ReactNode }) {
  const runtime = useRuntime();
  const [dismissed, setDismissed] = useState<Dismissed>(new Map());
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  const driving = useRuntimeSnapshot(snapshot => snapshot.mode !== 'manual');
  // Changes only when the set of possible banners does: the slot re-renders on that, not on every sample.
  const shown = useRuntimeSnapshot(snapshot => noticeCandidates(snapshot).map(({ id }) => id).join('\n'));

  const dismiss = useCallback(({ id, returns }: Pick<GlobalNotice, 'id' | 'returns'>) => {
    setDismissed(current => new Map([...current, [id, returns] as const].slice(-KEEP_EVENTS)));
  }, []);

  // A new mode retires the notice about how the last one ended, for good.
  useEffect(() => {
    const notice = runtime.getSnapshot().autonomyNotice;
    if (driving && notice) dismiss({ id: autonomyNoticeId(notice), returns: 'never' });
  }, [driving, runtime, dismiss]);

  // Let a condition's banner come back once its cause has gone, and a once-per-connection one next time.
  useEffect(() => {
    const present = new Set(shown.split('\n'));
    setDismissed(current => {
      const kept = [...current].filter(([id, returns]) =>
        returns === 'never' || (returns === 'afterCleared' ? present.has(id) : ready));
      return kept.length === current.size ? current : new Map(kept);
    });
  }, [shown, ready]);

  const store = useMemo(() => ({ dismissed, dismiss }), [dismissed, dismiss]);
  return <NoticeContext value={store}>{children}</NoticeContext>;
}

type Props = {
  /**
   * Shown only when no global banner is up: a screen's own hint (Drive's Aim hint) or toast. Keep it
   * short; it gives way to any safety banner.
   */
  fallback?: ReactNode;
};

/**
 * The notice slot under every top bar: the one safety banner the snapshot calls for (`ui/notices.ts`),
 * else `fallback`, else nothing (it takes no room then). Mounted by Faceplate.
 */
export function NoticeSlot({ fallback }: Props) {
  const runtime = useRuntime();
  const store = useContext(NoticeContext);
  if (!store) throw new Error('NoticeSlot must be inside NoticeProvider');
  const { dismissed, dismiss } = store;
  // A string, so the slot renders only when the banner it would show changes.
  const key = useRuntimeSnapshot(snapshot => {
    const notice = pickNotice(snapshot, dismissed);
    return notice ? `${notice.id}\n${notice.text}` : '';
  });
  const notice = key ? pickNotice(runtime.getSnapshot(), dismissed) : null;

  if (!notice) return fallback ? <View style={styles.slot}>{fallback}</View> : null;

  const act = () => {
    switch (notice.action.act) {
      case 'dismiss': return dismiss(notice);
      case 'clearError': return runtime.clearError('lastError');
      case 'clearSessionError': return runtime.clearError('sessionError');
      case 'reanchorHome': return runtime.reanchorHome();
      case 'disconnect': return void runtime.disconnect();
    }
  };

  return (
    <View style={styles.slot}>
      <Notice
        severity={notice.severity}
        text={notice.text}
        action={{ label: notice.action.label, accessibilityLabel: notice.action.accessibilityLabel, onPress: act }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  slot: { paddingHorizontal: EDGE, paddingTop: space.sm },
});
