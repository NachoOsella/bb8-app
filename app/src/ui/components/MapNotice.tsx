import { useEffect, useRef, useState } from 'react';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { autonomyNoticeKind } from '../notices';
import type { Severity } from '../theme';
import { Notice } from './Notice';

const SHOWN_MS = 2000;
const JUMP_M = 0.1;

/** An answer to what the person just did on the map: a tap, a long press, a start that did not take. */
export type MapReply = { text: string; severity?: Severity };

/**
 * A map toast (one compact line over the canvas's bottom, for a moment): why BB-8's marker just
 * moved without BB-8 moving, or that it arrived home. `reply`, the answer to what the person just
 * did, wins. Why BB-8 stopped, a lift and a lost position are global banners in the notice slot
 * (`ui/notices.ts`), not here.
 */
export function MapNotice({ reply }: { reply: MapReply | null }) {
  const runtime = useRuntime();
  const pose = useRuntimeSnapshot(snapshot => snapshot.pose);
  const reanchoredAtMs = useRuntimeSnapshot(snapshot => snapshot.lastReanchorAtMs);
  const localization = useRuntimeSnapshot(snapshot => snapshot.lastLocalizationEvent);
  const autonomy = useRuntimeSnapshot(snapshot => snapshot.autonomyNotice);
  const [notice, setNotice] = useState<string>();
  const last = useRef({ pose, reanchoredAtMs, localization, autonomy, atMs: 0 });

  useEffect(() => {
    const previous = last.current;
    const atMs = performance.now();
    last.current = { pose, reanchoredAtMs, localization, autonomy, atMs };
    // Most telling first: going home also recovers the position, and recovering it also moves the marker.
    if (reanchoredAtMs !== null && reanchoredAtMs !== previous.reanchoredAtMs) {
      setNotice('Position set to home');
      return;
    }
    if (autonomy && autonomy !== previous.autonomy && autonomyNoticeKind(autonomy.text) === 'arrived') {
      setNotice('Arrived home');
      return;
    }
    if (localization && localization !== previous.localization && localization.kind !== 'Lost') {
      setNotice('Position recovered');
      return;
    }
    const { latestSample, mapPath, slamLost } = runtime.getSnapshot();
    if (slamLost) return; // a lost marker wanders; that corrects nothing
    if (!pose || !previous.pose || !previous.atMs || mapPath.length < 2) return; // or the map was just cleared
    // Between two readings BB-8 can roll further than a jump, so discount what its speed explains.
    const speed = Math.hypot(latestSample?.vx ?? 0, latestSample?.vy ?? 0) / 1000;
    const rolled = 1.5 * speed * (atMs - previous.atMs) / 1000;
    if (Math.hypot(pose.x - previous.pose.x, pose.y - previous.pose.y) > JUMP_M + rolled) {
      setNotice(current => current ?? 'Position corrected');
    }
  }, [pose, reanchoredAtMs, localization, autonomy, runtime]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  if (reply) return <Notice compact severity={reply.severity ?? 'info'} text={reply.text} />;
  return notice ? <Notice compact severity="info" text={notice} /> : null;
}
