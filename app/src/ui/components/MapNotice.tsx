import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, fonts } from '../theme';

const SHOWN_MS = 2000;
const LOST_SHOWN_MS = 4000; // it asks for something, so it stays longer
const JUMP_M = 0.1;

/** Says why the robot's marker just moved without BB-8 moving, or that it can no longer be trusted. */
export function MapNotice() {
  const runtime = useRuntime();
  const pose = useRuntimeSnapshot(snapshot => snapshot.pose);
  const reanchoredAtMs = useRuntimeSnapshot(snapshot => snapshot.lastReanchorAtMs);
  const localization = useRuntimeSnapshot(snapshot => snapshot.lastLocalizationEvent);
  const [notice, setNotice] = useState<{ text: string; shownMs: number }>();
  const last = useRef({ pose, reanchoredAtMs, localization, atMs: 0 });

  useEffect(() => {
    const previous = last.current;
    const atMs = performance.now();
    last.current = { pose, reanchoredAtMs, localization, atMs };
    // Most telling first: going home also recovers the position, and recovering it also moves the marker.
    if (reanchoredAtMs !== null && reanchoredAtMs !== previous.reanchoredAtMs) {
      setNotice({ text: 'Position set to home', shownMs: SHOWN_MS });
      return;
    }
    if (localization && localization !== previous.localization) {
      setNotice(localization.kind === 'Lost'
        ? { text: 'Position uncertain — return home', shownMs: LOST_SHOWN_MS }
        : { text: 'Position recovered', shownMs: SHOWN_MS });
      return;
    }
    const { latestSample, mapPath, slamLost } = runtime.getSnapshot();
    if (slamLost) return; // a lost marker wanders; that corrects nothing
    if (!pose || !previous.pose || !previous.atMs || mapPath.length < 2) return; // or the map was just cleared
    // Between two readings BB-8 can roll further than a jump, so discount what its speed explains.
    const speed = Math.hypot(latestSample?.vx ?? 0, latestSample?.vy ?? 0) / 1000;
    const rolled = 1.5 * speed * (atMs - previous.atMs) / 1000;
    if (Math.hypot(pose.x - previous.pose.x, pose.y - previous.pose.y) > JUMP_M + rolled) {
      setNotice(current => current ?? { text: 'Position corrected', shownMs: SHOWN_MS });
    }
  }, [pose, reanchoredAtMs, localization, runtime]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), notice.shownMs);
    return () => clearTimeout(timer);
  }, [notice]);

  return notice ? <Notice text={notice.text} /> : null;
}

/** A line of text over the bottom of the map. */
export function Notice({ text }: { text: string }) {
  return (
    <View pointerEvents="none" style={styles.notice}>
      <Text accessibilityLiveRegion="polite" maxFontSizeMultiplier={1.3} style={styles.text}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  notice: { position: 'absolute', left: 0, right: 0, bottom: 12, alignItems: 'center' },
  text: {
    maxWidth: '90%', paddingHorizontal: 14, paddingVertical: 6, borderWidth: 1.5, borderColor: colors.cream,
    backgroundColor: colors.panel, color: colors.white, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, textAlign: 'center',
  },
});
