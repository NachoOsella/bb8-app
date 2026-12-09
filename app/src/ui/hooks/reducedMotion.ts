import { AccessibilityInfo } from 'react-native';

let reduced = false;
void AccessibilityInfo.isReduceMotionEnabled().then(value => { reduced = value; });
AccessibilityInfo.addEventListener('reduceMotionChanged', value => { reduced = value; });

/** Read when an animation is about to start; it never triggers a render. */
export const prefersReducedMotion = () => reduced;
