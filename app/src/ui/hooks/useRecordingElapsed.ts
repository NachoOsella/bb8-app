import { useEffect, useState } from 'react';
import { duration } from '../format';
import { useRuntimeSnapshot } from './useRuntime';

/** How long the recording has run ("1:23"), ticking once a second; null while not recording. */
export function useRecordingElapsed(): string | null {
  const startedAtMs = useRuntimeSnapshot(snapshot => snapshot.recordingStartedAtMs);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (startedAtMs === null) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAtMs]);

  return startedAtMs === null ? null : duration(nowMs - startedAtMs);
}
