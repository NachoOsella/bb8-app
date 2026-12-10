import { useMemo, type ReactNode } from 'react';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { touchesOnly } from './fingerTracker';

type Props = {
  /** Both callbacks should be stable. */
  onContact: () => void;
  onLift?: () => void;
  children: ReactNode;
};

/**
 * Acts the moment a finger lands on its one child, even while other fingers hold the joystick or
 * pan the map. TalkBack and switch access send no touches, so the child still needs an onPress.
 */
export function Contact({ onContact, onLift, children }: Props) {
  const gesture = usePanGesture(useMemo(
    () => ({ ...touchesOnly, onTouchesDown: onContact, onFinalize: onLift }),
    [onContact, onLift],
  ));
  return <GestureDetector gesture={gesture}>{children}</GestureDetector>;
}
