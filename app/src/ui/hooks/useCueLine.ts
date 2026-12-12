import { useEffect, useState } from 'react';
import { useRuntimeSnapshot } from './useRuntime';

const CUE_SHOWN_MS = 4000;

/** The last cue BB-8 reacted to (13B), for a few seconds after it happened; null otherwise. */
export function useCueLine(): string | null {
  const cue = useRuntimeSnapshot(snapshot => snapshot.autonomyCue);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!cue) return;
    setShown(cue.text);
    const timer = setTimeout(() => setShown(null), CUE_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [cue]);
  return shown;
}
