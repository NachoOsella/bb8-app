import { useCallback, useMemo, useRef, useState } from 'react';
import { PanResponder, StyleSheet, Text, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { colors, EDGE, fonts, touchTarget } from '../theme';
import { Hex } from './Hex';
import { Label } from './Type';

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
  const name = SWATCHES[selected]?.name ?? 'Not set';

  return (
    <View style={styles.picker}>
      <View style={styles.labels}>
        <Text maxFontSizeMultiplier={1.2} style={styles.title}>Light</Text>
        <Label>{name}</Label>
      </View>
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
        {/* Swatches ignore touches so locationX is always relative to the rail. */}
        {SWATCHES.map(({ name: swatch, rgb }, index) => (
          <View key={swatch} pointerEvents="none" style={styles.slot}>
            <Hex size={32} fill={colors.space} stroke={index === selected ? colors.white : colors.space} strokeWidth={2}>
              <Hex
                size={22}
                fill={swatch === 'Off' ? colors.space : css(rgb)}
                stroke={swatch === 'Off' ? colors.line : undefined}
              />
            </Hex>
          </View>
        ))}
      </View>
    </View>
  );
}

const css = ({ r, g, b }: Rgb) => `rgb(${r}, ${g}, ${b})`;
const clampIndex = (index: number) => Math.min(SWATCHES.length - 1, Math.max(0, index));

const styles = StyleSheet.create({
  picker: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: EDGE },
  labels: { width: 72 },
  title: { color: colors.white, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  rail: { flex: 1, flexDirection: 'row', height: touchTarget },
  slot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
