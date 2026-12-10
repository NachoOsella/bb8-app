import { useEffect, useMemo, useRef, useState } from 'react';
import { useTapGesture } from 'react-native-gesture-handler';

const LONGEST_PRESS_MS = 10_000;

/**
 * A button press that also works while other fingers drive or pan the map, which Pressable's does
 * not (see fingerTracker). Not for buttons in a scrolling list: scrolling does not cancel it.
 */
export function useTap(onTap: () => void) {
  const [pressed, setPressed] = useState(false);
  const latest = useRef(onTap);
  useEffect(() => { latest.current = onTap; });

  const gesture = useTapGesture(useMemo(() => ({
    disableReanimated: true,
    cancelsJSResponder: false,
    shouldCancelWhenOutside: true,
    maxDuration: LONGEST_PRESS_MS,
    onBegin: () => setPressed(true),
    onActivate: () => latest.current(),
    onFinalize: () => setPressed(false),
  }), []));

  /** For the View that shows the button; TalkBack's double tap arrives as "activate". */
  const button = {
    accessible: true,
    accessibilityRole: 'button',
    accessibilityActions: [{ name: 'activate' }],
    onAccessibilityAction: onTap,
  } as const;

  return { gesture, pressed, button };
}
