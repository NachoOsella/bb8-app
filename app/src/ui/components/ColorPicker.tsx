import { useCallback, useMemo, useRef, useState } from 'react';
import { PanResponder, StyleSheet, Text, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { colors, space, touchTarget } from '../theme';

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

/** One touch target as wide as the panel: tap a dot or slide to it; lifting the finger sends the color. */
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
  const shown = SWATCHES[selected];
  const name = shown?.name ?? 'Not set';

  return (
    <View style={styles.picker}>
      <View style={styles.labels}>
        <Text style={styles.label}>Light color</Text>
        <Text style={styles.name}>{name}</Text>
      </View>
      <View style={[styles.lens, { backgroundColor: lensColor(shown) }]} />
      <View
        {...responder.panHandlers}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Light color"
        accessibilityValue={{ text: name }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) => {
          commit(clampIndex(selected + (nativeEvent.actionName === 'increment' ? 1 : -1)));
        }}
        onLayout={({ nativeEvent }) => { width.current = nativeEvent.layout.width; }}
        style={styles.rail}
      >
        {/* Dots ignore touches so locationX is always relative to the rail. */}
        {SWATCHES.map(({ name: dot, rgb }, index) => (
          <View key={dot} pointerEvents="none" style={styles.slot}>
            <View style={[styles.ring, index === selected && styles.ringSelected]}>
              <View style={[styles.dot, { backgroundColor: css(rgb) }]} />
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

const css = ({ r, g, b }: Rgb) => `rgb(${r}, ${g}, ${b})`;
const clampIndex = (index: number) => Math.min(SWATCHES.length - 1, Math.max(0, index));

function lensColor(swatch: (typeof SWATCHES)[number] | undefined) {
  if (!swatch) return colors.recess;
  return swatch.name === 'Off' ? colors.ink : css(swatch.rgb);
}

const styles = StyleSheet.create({
  picker: { flexGrow: 1, justifyContent: 'center' },
  labels: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: space.lg },
  label: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  name: { color: colors.ink, fontSize: 14, lineHeight: 20 },
  lens: {
    flexGrow: 1, minHeight: 36, maxHeight: 72, marginTop: 6, marginHorizontal: space.lg,
    borderRadius: 36, borderWidth: 2, borderColor: colors.ink,
  },
  rail: { flexDirection: 'row', height: touchTarget, marginTop: space.xs, marginHorizontal: space.md },
  slot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  ring: {
    width: 34, height: 34, borderRadius: 17, borderWidth: 2, borderColor: 'transparent',
    alignItems: 'center', justifyContent: 'center',
  },
  ringSelected: { borderColor: colors.ink },
  dot: { width: 20, height: 20, borderRadius: 10, borderWidth: 1, borderColor: 'rgba(0, 0, 0, 0.25)' },
});
