import { useCallback, useMemo, useRef, useState } from 'react';
import { PanResponder, StyleSheet, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { colors, EDGE, radius, space, stroke, touchTarget } from '../theme';
import { Body } from './Type';

const SWATCHES: readonly { name: string; rgb: Rgb }[] = [
  { name: 'Orange', rgb: { r: 255, g: 80, b: 0 } },
  { name: 'Red', rgb: { r: 255, g: 0, b: 0 } },
  { name: 'Cyan', rgb: { r: 0, g: 255, b: 255 } },
  { name: 'Green', rgb: { r: 0, g: 255, b: 0 } },
  { name: 'Blue', rgb: { r: 0, g: 0, b: 255 } },
  { name: 'Purple', rgb: { r: 160, g: 0, b: 255 } },
  { name: 'White', rgb: { r: 255, g: 255, b: 255 } },
  { name: 'Off', rgb: { r: 0, g: 0, b: 0 } },
];

type Props = {
  value: Rgb | null;
  /** Must be stable. Resolves once the robot accepted or rejected the color. */
  onChange: (rgb: Rgb) => Promise<void>;
};

/** The name and the chosen color, then one touch target as wide as the column: tap a dot or slide to it; lifting the finger sends the color. */
export function ColorPicker({ value, onChange }: Props) {
  const [preview, setPreview] = useState<number | null>(null);
  const width = useRef(1);

  const commit = useCallback((index: number) => {
    const swatch = SWATCHES[index];
    if (!swatch) return;
    setPreview(index);
    void onChange(swatch.rgb).finally(() => setPreview(current => (current === index ? null : current)));
  }, [onChange]);

  const responder = useMemo(() => {
    let origin = 0;
    let picked = 0;
    const pick = (x: number) => {
      picked = clampIndex(Math.floor((x / width.current) * SWATCHES.length));
      setPreview(picked);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: ({ nativeEvent }) => {
        origin = nativeEvent.locationX;
        pick(origin);
      },
      onPanResponderMove: (_, { dx }) => pick(origin + dx),
      onPanResponderRelease: () => commit(picked),
      onPanResponderTerminate: () => setPreview(null),
    });
  }, [commit]);

  const confirmed = SWATCHES.findIndex(({ rgb }) => value?.r === rgb.r && value.g === rgb.g && value.b === rgb.b);
  const selected = preview ?? confirmed;
  const name = SWATCHES[selected]?.name ?? 'Not set';

  return (
    <View style={styles.picker}>
      <View style={styles.labels}>
        <Body color={colors.textPrimary}>LED color</Body>
        <Body numberOfLines={1}>{name}</Body>
      </View>
      <View
        {...responder.panHandlers}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="LED color"
        accessibilityValue={{ text: name }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) => {
          commit(clampIndex(selected + (nativeEvent.actionName === 'increment' ? 1 : -1)));
        }}
        onLayout={({ nativeEvent }) => { width.current = nativeEvent.layout.width; }}
        style={styles.rail}
      >
        {/* Swatches ignore touches so locationX is always relative to the rail. */}
        {SWATCHES.map(({ name: swatch, rgb }, index) => (
          <View key={swatch} pointerEvents="none" style={styles.slot}>
            <View style={[styles.ring, index === selected && styles.ringOn]}>
              <View style={[styles.swatch, swatch === 'Off' ? styles.off : { backgroundColor: css(rgb) }]} />
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

const css = ({ r, g, b }: Rgb) => `rgb(${r}, ${g}, ${b})`;
const clampIndex = (index: number) => Math.min(SWATCHES.length - 1, Math.max(0, index));

const SWATCH = 24;
const RING = SWATCH + 2 * (stroke.focus + 3);

const styles = StyleSheet.create({
  picker: { paddingHorizontal: EDGE, gap: space.xs },
  labels: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md },
  rail: { flexDirection: 'row', height: touchTarget },
  slot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  // A light is a round thing: circles. The chosen one gets a 2 dp ring a little way out.
  ring: {
    width: RING, height: RING, borderRadius: radius.round, alignItems: 'center', justifyContent: 'center',
    borderWidth: stroke.focus, borderColor: 'transparent',
  },
  ringOn: { borderColor: colors.textPrimary },
  swatch: { width: SWATCH, height: SWATCH, borderRadius: radius.round },
  off: { borderWidth: 1, borderColor: colors.stroke },
});
