import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Animated, Easing, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { DeviceInfo } from '../../runtime';
import { prefersReducedMotion } from '../hooks/reducedMotion';
import { colors, space } from '../theme';

const WEAK_DBM = -100;
const STRONG_DBM = -30;
const TICKS = Array.from({ length: 29 }, (_, index) => WEAK_DBM + index * 2.5);

const TOP = 40; // room for the name above the highest line
const BOTTOM = 30; // room for the address below the lowest line
const ROW = 64;
const AXIS = 62;
const ELBOW = 90;
const LABEL = 104;

type Props = {
  devices: readonly DeviceInfo[];
  selectedId: string | undefined;
  scanning: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
};

/** A radio dial: every robot sits at its signal strength, weak at the top and strong at the bottom. */
export function Tuner({ devices, selectedId, scanning, disabled, onSelect }: Props) {
  const [viewport, setViewport] = useState(0);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const height = Math.max(viewport, TOP + BOTTOM + Math.max(1, devices.length - 1) * ROW);

  return (
    <ScrollView
      ref={scroll}
      // With more robots than fit, start at the strong end of the scale.
      onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
      overScrollMode="never"
      onLayout={({ nativeEvent }) => setViewport(nativeEvent.layout.height)}
      style={styles.tuner}
    >
      {viewport > 0 && (
        <View accessibilityRole="radiogroup" style={{ height }}>
          <Scale height={height} />
          {scanning && <Needle height={height} />}
          {devices.length === 0 && <EmptyState scanning={scanning} />}
          {placeRows(devices, height).map(({ device, line, mark }) => (
            <Station
              key={device.id}
              device={device}
              line={line}
              mark={mark}
              selected={device.id === selectedId}
              disabled={disabled}
              onSelect={onSelect}
            />
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function scaleY(dbm: number, height: number) {
  const share = (Math.min(STRONG_DBM, Math.max(WEAK_DBM, dbm)) - WEAK_DBM) / (STRONG_DBM - WEAK_DBM);
  return TOP + share * (height - TOP - BOTTOM);
}

/** `mark` is the true position on the scale; `line` is where the label fits without touching another. */
function placeRows(devices: readonly DeviceInfo[], height: number) {
  const rows = devices.map(device => {
    const mark = device.rssi === null ? null : scaleY(device.rssi, height);
    return { device, mark, line: mark ?? TOP };
  }).sort((a, b) => a.line - b.line || a.device.id.localeCompare(b.device.id));

  let highest = TOP;
  for (const row of rows) {
    row.line = Math.max(row.line, highest);
    highest = row.line + ROW;
  }
  let lowest = height - BOTTOM;
  for (const row of rows.slice().reverse()) {
    row.line = Math.min(row.line, lowest);
    lowest = row.line - ROW;
  }
  return rows;
}

function Scale({ height }: { height: number }) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
    >
      {TICKS.map(dbm => {
        const major = dbm % 10 === 0;
        const top = scaleY(dbm, height);
        return (
          <View key={dbm}>
            <View style={[styles.tick, major && styles.tickMajor, { top }]} />
            {dbm % 20 === 0 && (
              <Text maxFontSizeMultiplier={1.2} style={[styles.tickLabel, { top: top - 10 }]}>{dbm}</Text>
            )}
          </View>
        );
      })}
    </View>
  );
}

function Needle({ height }: { height: number }) {
  const [travel] = useState(() => new Animated.Value(0));

  useEffect(() => {
    if (prefersReducedMotion()) return;
    const sweep = (toValue: number) => Animated.timing(travel, {
      toValue, duration: 2800, easing: Easing.inOut(Easing.cubic), useNativeDriver: true,
    });
    const loop = Animated.loop(Animated.sequence([sweep(1), sweep(0)]));
    loop.start();
    return () => loop.stop();
  }, [travel]);

  const translateY = travel.interpolate({ inputRange: [0, 1], outputRange: [TOP, height - BOTTOM] });
  return <Animated.View pointerEvents="none" style={[styles.needle, { transform: [{ translateY }] }]} />;
}

type StationProps = {
  device: DeviceInfo;
  line: number;
  mark: number | null;
  selected: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
};

function Station({ device, line, mark, selected, disabled, onSelect }: StationProps) {
  const name = device.name ?? 'BB-8';
  const signal = device.rssi === null ? 'Signal unknown' : `${device.rssi} dBm`;
  const stroke = { backgroundColor: selected ? colors.orange : colors.faint };

  return (
    <>
      {mark !== null && (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, selected && styles.front]}>
          <View style={[styles.mark, stroke, { top: mark }]} />
          <View style={[styles.elbow, stroke, { top: Math.min(mark, line), height: Math.abs(mark - line) + 2 }]} />
        </View>
      )}
      <View pointerEvents="none" style={[styles.line, stroke, { top: line }]} />
      <Pressable
        accessibilityRole="radio"
        accessibilityLabel={`${name}, ${signal}, ${device.id}`}
        accessibilityState={{ checked: selected, disabled }}
        disabled={disabled}
        onPress={() => onSelect(device.id)}
        style={[styles.station, { top: line - TOP }]}
      >
        <View style={styles.nameBox}>
          <Text
            maxFontSizeMultiplier={1.1}
            numberOfLines={1}
            style={[styles.name, selected && styles.nameSelected]}
          >
            {name}
          </Text>
        </View>
        <View style={styles.meta}>
          <Text maxFontSizeMultiplier={1.1} numberOfLines={1} style={styles.address}>{device.id}</Text>
          <Text maxFontSizeMultiplier={1.1} style={styles.signal}>{signal}</Text>
        </View>
      </Pressable>
    </>
  );
}

function EmptyState({ scanning }: { scanning: boolean }) {
  return (
    <View accessibilityLiveRegion="polite" style={styles.empty}>
      <Text style={styles.emptyTitle}>{scanning ? 'Looking for BB-8…' : 'No BB-8 found yet'}</Text>
      <Text style={styles.emptyText}>
        Wake BB-8, keep it close to your phone, and {scanning ? 'wait for it to appear here.' : 'tap Scan.'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  tuner: { flex: 1 },
  tick: { position: 'absolute', left: AXIS, width: 10, height: 1, backgroundColor: colors.faint },
  tickMajor: { width: 20, backgroundColor: colors.ink },
  tickLabel: {
    position: 'absolute', left: 0, width: AXIS - space.sm, textAlign: 'right',
    color: colors.muted, fontSize: 13, lineHeight: 20, fontVariant: ['tabular-nums'],
  },
  needle: { position: 'absolute', top: 0, left: AXIS, width: 34, height: 2, backgroundColor: colors.ink },
  front: { zIndex: 1 },
  mark: { position: 'absolute', left: AXIS, width: ELBOW - AXIS, height: 2 },
  elbow: { position: 'absolute', left: ELBOW - 2, width: 2 },
  line: { position: 'absolute', left: ELBOW, right: 20, height: 2 },
  station: { position: 'absolute', left: LABEL, right: space.lg, height: ROW },
  nameBox: { height: TOP - 4, justifyContent: 'flex-end' },
  name: { color: colors.muted, fontSize: 24, lineHeight: 30, fontWeight: '500', includeFontPadding: false },
  nameSelected: { color: colors.ink },
  meta: { flexDirection: 'row', justifyContent: 'space-between', gap: space.sm, marginTop: 8 },
  address: { flexShrink: 1, color: colors.muted, fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  signal: { color: colors.ink, fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  empty: {
    position: 'absolute', top: 0, bottom: 0, left: LABEL + space.sm, right: space.lg, justifyContent: 'center', gap: 6,
  },
  emptyTitle: { color: colors.ink, fontSize: 18, lineHeight: 24, fontWeight: '500' },
  emptyText: { color: colors.muted, fontSize: 15, lineHeight: 21 },
});
