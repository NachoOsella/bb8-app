import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Easing, useDerivedValue, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { Canvas, Circle, Group, Path, Rect, SweepGradient, vec } from 'react-native-skia';
import type { DeviceInfo } from '../../runtime';
import { colors, EDGE, fonts, space } from '../theme';
import { hexPath } from './Dial';
import { Hex } from './Hex';
import { Rail } from './Rail';
import { Body, Label, Reading } from './Type';

const WEAK_DBM = -100;
const STRONG_DBM = -30;
const RINGS = [-50, -70, -90] as const;
const ROW = 60;
const MIN_SCOPE = 170;
const MAX_SCOPE = 300;
const SWEEP = { duration: 2800, easing: Easing.linear };

type Props = {
  devices: readonly DeviceInfo[];
  selectedId: string | undefined;
  scanning: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
};

/** A targeting scope with the phone in the middle: the stronger a robot's signal, the closer it sits. */
export function Scope({ devices, selectedId, scanning, disabled, onSelect }: Props) {
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const below = devices.length ? devices.length * ROW + space.md : 96;
  const size = Math.max(MIN_SCOPE, Math.min(MAX_SCOPE, viewport.width - 2 * EDGE, viewport.height - below - space.md));

  return (
    <ScrollView
      overScrollMode="never"
      onLayout={({ nativeEvent: { layout } }) => setViewport({ width: layout.width, height: layout.height })}
      style={styles.scroll}
      contentContainerStyle={styles.content}
    >
      {viewport.height > 0 && (
        <>
          <Screen size={size} devices={devices} selectedId={selectedId} scanning={scanning} />
          {devices.length === 0 ? <EmptyState scanning={scanning} /> : (
            <View accessibilityRole="radiogroup" style={styles.list}>
              {devices.map((device, index) => (
                <Robot
                  key={device.id}
                  device={device}
                  selected={device.id === selectedId}
                  disabled={disabled}
                  last={index === devices.length - 1}
                  onSelect={onSelect}
                />
              ))}
            </View>
          )}
        </>
      )}
    </ScrollView>
  );
}

const share = (dbm: number) => (STRONG_DBM - Math.min(STRONG_DBM, Math.max(WEAK_DBM, dbm))) / (STRONG_DBM - WEAK_DBM);

/** Only the distance means something; robots are fanned out so that none hides another. */
function spot(index: number, dbm: number | null, reach: number) {
  const angle = (40 + index * 137.5) * Math.PI / 180;
  const distance = reach * Math.max(0.16, share(dbm ?? WEAK_DBM));
  return { x: distance * Math.sin(angle), y: -distance * Math.cos(angle) };
}

type ScreenProps = Pick<Props, 'devices' | 'selectedId' | 'scanning'> & { size: number };

function Screen({ size, devices, selectedId, scanning }: ScreenProps) {
  const rim = size / 2;
  const side = rim * Math.sqrt(3) / 2; // the hexagon is narrower than it is tall
  const reach = side - 8;
  const gap = reach * 0.14;
  const cross = `M${-side} 0H${-gap}M${gap} 0H${side}M0 ${-rim}V${-gap}M0 ${gap}V${rim}`;
  // The order they were found in, so that a robot does not jump when another gets stronger.
  const order = useRef<string[]>([]);
  const spots = devices.map(device => {
    if (!order.current.includes(device.id)) order.current.push(device.id);
    return { id: device.id, ...spot(order.current.indexOf(device.id), device.rssi, reach) };
  });

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{ width: size, height: size }}
    >
      <Canvas style={StyleSheet.absoluteFill}>
        <Group transform={[{ translateX: rim }, { translateY: rim }]}>
          <Path path={hexPath(rim - 1)} color={colors.well} />
          {scanning && <Sweep radius={reach} />}
          <Path path={hexPath(rim - 1)} style="stroke" strokeWidth={1.5} color={colors.line} />
          {RINGS.map(dbm => (
            <Circle key={dbm} cx={0} cy={0} r={reach * share(dbm)} style="stroke" strokeWidth={1} color={colors.line} opacity={0.7} />
          ))}
          <Path path={cross} style="stroke" strokeWidth={1} color={colors.lineDim} />
          <Rect x={-4} y={-4} width={8} height={8} color={colors.white} />
          <Rect x={-2.5} y={-2.5} width={5} height={5} color={colors.well} />
          {spots.map(({ id, x, y }) => (
            <Group key={id} transform={[{ translateX: x }, { translateY: y }]}>
              {id === selectedId ? (
                <>
                  <Path path={hexPath(20)} style="stroke" strokeWidth={1.5} color={colors.cream} />
                  <Circle cx={0} cy={0} r={9} color={colors.ceramic} />
                  <Circle cx={0} cy={0} r={6} style="stroke" strokeWidth={2.5} color={colors.orange} />
                </>
              ) : <Path path="M0 -9L8 6H-8Z" color={colors.coral} />}
            </Group>
          ))}
        </Group>
      </Canvas>
      {RINGS.map(dbm => (
        <View key={dbm} style={[styles.ringLabel, { top: rim + reach * share(dbm) - 8 }]}>
          <Label maxFontSizeMultiplier={1} style={styles.ringText}>{dbm}</Label>
        </View>
      ))}
    </View>
  );
}

function Sweep({ radius }: { radius: number }) {
  const turn = useSharedValue(0);
  useEffect(() => { turn.value = withRepeat(withTiming(2 * Math.PI, SWEEP), -1); }, [turn]);
  const transform = useDerivedValue(() => [{ rotate: turn.value }]);
  const glow = useMemo(() => [`${colors.cyan}00`, `${colors.cyan}00`, `${colors.cyan}66`], []);
  return (
    <Group transform={transform}>
      <Circle cx={0} cy={0} r={radius}>
        <SweepGradient c={vec(0, 0)} colors={glow} positions={[0, 0.72, 1]} />
      </Circle>
    </Group>
  );
}

type RobotProps = {
  device: DeviceInfo;
  selected: boolean;
  disabled: boolean;
  last: boolean;
  onSelect: (id: string) => void;
};

function Robot({ device, selected, disabled, last, onSelect }: RobotProps) {
  const name = device.name ?? 'BB-8';
  const signal = device.rssi === null ? 'Signal unknown' : `${device.rssi} dBm`;
  return (
    <>
      <Pressable
        accessibilityRole="radio"
        accessibilityLabel={`${name}, ${signal}, ${device.id}`}
        accessibilityState={{ checked: selected, disabled }}
        disabled={disabled}
        onPress={() => onSelect(device.id)}
        style={({ pressed }) => [styles.robot, pressed && styles.pressed]}
      >
        <Hex size={22} fill={selected ? colors.cream : colors.space} stroke={selected ? colors.cream : colors.line} />
        <View style={styles.robotName}>
          <Text maxFontSizeMultiplier={1.1} numberOfLines={1} style={[styles.name, selected && styles.nameSelected]}>{name}</Text>
          <Label style={styles.address}>{device.id}</Label>
        </View>
        <Reading color={selected ? colors.cream : colors.muted} style={styles.signal}>
          {device.rssi ?? '–'}<Text style={styles.unit}> dBm</Text>
        </Reading>
      </Pressable>
      {!last && <Rail color={colors.lineDim} nodes={[]} />}
    </>
  );
}

function EmptyState({ scanning }: { scanning: boolean }) {
  return (
    <View accessibilityLiveRegion="polite" style={styles.empty}>
      <Text maxFontSizeMultiplier={1.3} style={styles.emptyTitle}>{scanning ? 'Looking for BB-8…' : 'No BB-8 found yet'}</Text>
      <Body style={styles.emptyText}>
        Wake BB-8, keep it close to your phone, and {scanning ? 'wait for it to appear here.' : 'tap Scan.'}
      </Body>
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: space.sm, paddingVertical: space.sm },
  ringLabel: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  ringText: { fontSize: 10, letterSpacing: 0.5, marginLeft: 34 },
  list: { alignSelf: 'stretch', paddingHorizontal: EDGE },
  robot: { minHeight: ROW - 7, flexDirection: 'row', alignItems: 'center', gap: 14 },
  pressed: { opacity: 0.6 },
  robotName: { flex: 1 },
  name: { color: colors.muted, fontFamily: fonts.medium, fontSize: 20, lineHeight: 25 },
  nameSelected: { color: colors.white },
  address: { letterSpacing: 0.6 },
  signal: { fontSize: 24, lineHeight: 30 },
  unit: { color: colors.muted, fontFamily: fonts.regular, fontSize: 13 },
  empty: { alignItems: 'center', gap: 4, paddingHorizontal: EDGE },
  emptyTitle: { color: colors.white, fontFamily: fonts.medium, fontSize: 18, lineHeight: 24 },
  emptyText: { maxWidth: 300, textAlign: 'center' },
});
