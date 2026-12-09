import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRuntime, type Runtime, type RuntimeSnapshot } from '../../runtime';

const RuntimeContext = createContext<Runtime | null>(null);

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [runtime, setRuntime] = useState<Runtime | null>(null);

  // Created in the effect so Fast Refresh, which re-runs effects, never leaves a disposed runtime.
  useEffect(() => {
    const created = createRuntime();
    setRuntime(created);
    return () => void created.dispose();
  }, []);

  return runtime && <RuntimeContext value={runtime}>{children}</RuntimeContext>;
}

export function useRuntime(): Runtime {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error('useRuntime must be used inside RuntimeProvider');
  return runtime;
}

/** Re-renders only when the selected field changes; select a field, do not build a new object. */
export function useRuntimeSnapshot<T>(select: (snapshot: RuntimeSnapshot) => T): T {
  const runtime = useRuntime();
  return useSyncExternalStore(runtime.subscribe, () => select(runtime.getSnapshot()));
}
