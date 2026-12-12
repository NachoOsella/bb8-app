import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Easing, useDerivedValue, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { Canvas, Circle, Group, RoundedRect, SweepGradient, vec } from 'react-native-skia';
import type { DeviceInfo } from '../../runtime';
import { prefersReducedMotion } from '../hooks/reducedMotion';
import { colors, control, EDGE, motion, radius, space } from '../theme';
import { Body, Caption, Heading, Small } from './Type';

const WEAK_DBM = -100;
const STRONG_DBM = -30;
const RINGS = [-50, -70, -90] as const;
const ROW = control.rowHeightTwoLine;
const MIN_SCOPE = 150;
const MAX_SCOPE = 232;
const SWEEP = { duration: motion.scanTurn, easing: Easing.linear };

type Props = {
  devices: readonly DeviceInfo[];
  selectedId: string | undefined;
  scanning: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
};

/**
 * The robots in reach, around the phone: the stronger a robot's signal, the closer to the middle it
 * sits. Under it, the same robots as a list to choose from.
 */
export function Scope({ devices, selectedId, scanning, disabled, onSelect }: Props) {
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const below = devices.length ? devices.length * ROW + space.lg : 112;
  const size = Math.max(MIN_SCOPE, Math.min(MAX_SCOPE, viewport.width - 2 * EDGE, viewport.height - below - space.lg));

  return (
    <ScrollView
      overScrollMode="never"
      onLayout={({ nativeEvent: { layout } }) => setViewport({ width: layout.width, height: layout.height })}
      style={styles.scroll}
      contentContainerStyle={styles.content}
    >
      {viewport.height > 0 && (
        <>
          <View style={styles.scope}>
            <Screen size={size} devices={devices} selectedId={selectedId} scanning={scanning} />
          </View>
          {devices.length === 0 ? <EmptyState scanning={scanning} /> : (
            <View accessibilityRole="radiogroup" accessibilityLabel="Robots found" style={styles.list}>
              {devices.map(device => (
                <Robot
                  key={device.id}
                  device={device}
                  selected={device.id === selectedId}
                  disabled={disabled}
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
  const distance = reach * Math.max(0.2, share(dbm ?? WEAK_DBM));
  return { x: distance * Math.sin(angle), y: -distance * Math.cos(angle) };
}

const dbmText = (dbm: number) => `${dbm}`.replace('-', '−');

type ScreenProps = Pick<Props, 'devices' | 'selectedId' | 'scanning'> & { size: number };

function Screen({ size, devices, selectedId, scanning }: ScreenProps) {
  const rim = size / 2;
  const reach = rim - 10;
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
          <Circle cx={0} cy={0} r={rim - 1} color={colors.sunk} />
          {scanning && !prefersReducedMotion() && <Sweep radius={rim - 1} />}
          <Circle cx={0} cy={0} r={rim - 0.5} style="stroke" strokeWidth={1} color={colors.hairline} />
          {RINGS.map(dbm => (
            <Circle key={dbm} cx={0} cy={0} r={reach * share(dbm)} style="stroke" strokeWidth={1} color={colors.stroke} opacity={0.5} />
          ))}
          {/* The phone, upright in the middle. */}
          <RoundedRect x={-5} y={-8} width={10} height={16} r={2} color={colors.textSecondary} />
          {spots.map(({ id, x, y }) => {
            const selected = id === selectedId;
            return (
              <Group key={id} transform={[{ translateX: x }, { translateY: y }]} opacity={selected ? 1 : 0.5}>
                {selected && <Circle cx={0} cy={0} r={14} style="stroke" strokeWidth={2} color={colors.cream} />}
                <Circle cx={0} cy={0} r={8} color={colors.ceramic} />
                <Circle cx={0} cy={0} r={5.5} style="stroke" strokeWidth={2} color={colors.orange} />
              </Group>
            );
          })}
        </Group>
      </Canvas>
      {RINGS.map(dbm => (
        <View key={dbm} style={[styles.ringLabel, { top: rim - 8, left: rim + reach * share(dbm) - 14 }]}>
          <Caption maxFontSizeMultiplier={1} style={styles.ringText}>{dbmText(dbm)}</Caption>
        </View>
      ))}
    </View>
  );
}

/** Turns while scanning: the only motion nobody triggered. Off under reduced motion. */
function Sweep({ radius: r }: { radius: number }) {
  const turn = useSharedValue(0);
  useEffect(() => { turn.value = withRepeat(withTiming(2 * Math.PI, SWEEP), -1); }, [turn]);
  const transform = useDerivedValue(() => [{ rotate: turn.value }]);
  const glow = useMemo(() => [`${colors.cyan}00`, `${colors.cyan}00`, `${colors.cyan}55`], []);
  return (
    <Group transform={transform}>
      <Circle cx={0} cy={0} r={r}>
        <SweepGradient c={vec(0, 0)} colors={glow} positions={[0, 0.75, 1]} />
      </Circle>
    </Group>
  );
}

type RobotProps = {
  device: DeviceInfo;
  selected: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
};

/** A robot to choose. The id stays: two BB-8s look the same otherwise. */
function Robot({ device, selected, disabled, onSelect }: RobotProps) {
  const name = device.name ?? 'BB-8';
  const signal = device.rssi === null ? 'signal unknown' : `${device.rssi} dBm`;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={`${name}, ${signal}, ${device.id}`}
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={() => onSelect(device.id)}
      style={({ pressed }) => [styles.robot, selected && styles.robotSelected, pressed && styles.pressed]}
    >
      <View style={[styles.radio, selected && styles.radioOn]}>
        {selected && <View style={styles.radioDot} />}
      </View>
      <View style={styles.robotText}>
        <Body numberOfLines={1} color={colors.textPrimary}>{name}</Body>
        <Small numberOfLines={1}>{device.id}</Small>
      </View>
      <Body color={selected ? colors.cream : colors.textSecondary}>
        {device.rssi === null ? '–' : dbmText(device.rssi)}
        <Caption> dBm</Caption>
      </Body>
    </Pressable>
  );
}

function EmptyState({ scanning }: { scanning: boolean }) {
  return (
    <View accessibilityLiveRegion="polite" style={styles.empty}>
      <Heading>{scanning ? 'Looking for BB-8…' : 'No BB-8 found yet'}</Heading>
      <Body>
        Wake BB-8, keep it close to your phone, and {scanning ? 'wait for it to appear here.' : 'tap Scan.'}
      </Body>
    </View>
  );
}

const RADIO = 20;

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { flexGrow: 1, paddingTop: space.md, paddingBottom: space.sm, gap: space.lg },
  scope: { alignItems: 'center' },
  // On the rings' right, where they cross the middle line, with the well's color behind to cut the ring.
  ringLabel: { position: 'absolute', width: 28, alignItems: 'center', backgroundColor: colors.sunk },
  ringText: { color: colors.textSecondary },
  list: { alignSelf: 'stretch' },
  robot: {
    minHeight: ROW, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: EDGE,
  },
  robotSelected: { backgroundColor: colors.raised },
  pressed: { backgroundColor: colors.raisedHigh },
  radio: {
    width: RADIO, height: RADIO, borderRadius: radius.round, borderWidth: 1.5, borderColor: colors.stroke,
    alignItems: 'center', justifyContent: 'center',
  },
  radioOn: { borderColor: colors.cream },
  radioDot: { width: 10, height: 10, borderRadius: radius.round, backgroundColor: colors.cream },
  robotText: { flex: 1, minWidth: 0 },
  empty: { gap: space.xs, paddingHorizontal: EDGE },
});
