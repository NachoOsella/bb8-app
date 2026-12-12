import { useEffect, useRef, useSyncExternalStore } from 'react';

/** A level inside a sheet's body (a session opened from the list) that Back leaves first. */
export type InnerBack = Readonly<{ to: string; onBack: () => void }>;

let current: InnerBack | null = null;
const listeners = new Set<() => void>();

function set(next: InnerBack | null) {
  current = next;
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The open sheet's inner level, if any: the sheet header shows `‹ {to}` and Back calls `onBack`. */
export function useInnerBack(): InnerBack | null {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/**
 * While `active`, the sheet's top bar Back (and Android's Back) goes to `to` inside the body instead
 * of to the parent sheet. Cleared when inactive or unmounted, so it never outlives its sheet.
 */
export function useProvideInnerBack(active: boolean, to: string, onBack: () => void) {
  const latest = useRef(onBack);
  useEffect(() => { latest.current = onBack; });
  useEffect(() => {
    if (!active) return undefined;
    const entry: InnerBack = { to, onBack: () => latest.current() };
    set(entry);
    return () => { if (current === entry) set(null); };
  }, [active, to]);
}
