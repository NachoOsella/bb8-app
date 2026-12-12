import { useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { PacketTrace, Phase10TopCandidateSummary } from '../../runtime';
import { SectionHeading } from '../components/SectionHeading';
import { SpeedTrace, type Trace } from '../components/SpeedTrace';
import { Body, Caption, Heading, Label, Small } from '../components/Type';
import { connectionStatus, intentLine, measure, plural, powerStatus, TOP_SPEEDS } from '../format';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, EDGE, fonts, maxFontSize, radius, space, type } from '../theme';

// Runtime refreshes these readings four times a second, so each block selects its own fields.

/** The context line: the robot's name, or the connection status without one. */
export function DiagnosticsSubtitle() {
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  const connection = useRuntimeSnapshot(snapshot => snapshot.connection);
  return <Small numberOfLines={1}>{device ? device.name ?? 'BB-8' : connectionStatus(connection).label}</Small>;
}

/**
 * The debug home (ia.md §6.13). Dense on purpose, but ordered: the link first, then what BB-8
 * senses now, then each model or planner only when it has something to say, then raw packets.
 */
export function DiagnosticsBody() {
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  const trace = useRef<Trace>([]);
  return (
    <ScrollView overScrollMode="never" contentContainerStyle={styles.content}>
      <SectionHeading first>Link</SectionHeading>
      <Link />

      <SectionHeading>Live</SectionHeading>
      {ready ? <SpeedTrace kept={trace} compact={false} /> : <Small style={styles.note}>Connect BB-8 to see live readings.</Small>}
      <Sensors />

      <Models />
      <Assist />
      <Localization />
      <Phase10 />
      <Packets />
    </ScrollView>
  );
}


function Link() {
  const connection = useRuntimeSnapshot(snapshot => snapshot.connection);
  const reconnecting = useRuntimeSnapshot(snapshot => snapshot.reconnecting);
  const latency = useRuntimeSnapshot(snapshot => snapshot.diagnostics.avgLatencyMs);
  const errors = useRuntimeSnapshot(snapshot => snapshot.diagnostics.errorCount);
  const battery = useRuntimeSnapshot(snapshot => snapshot.battery);
  const rssi = useRuntimeSnapshot(snapshot => snapshot.connectedDevice?.rssi ?? null);
  const maxSpeed = useRuntimeSnapshot(snapshot => snapshot.maxSpeed);
  const status = connectionStatus(connection);
  const step = TOP_SPEEDS.find(({ value }) => value === maxSpeed);

  return (
    <View style={styles.block}>
      <Value name="Connection" value={reconnecting && connection.kind === 'disconnected' ? 'Reconnecting…' : status.label} color={status.color} />
      {rssi !== null && <Value name="Signal" value={`${measure(rssi)} dBm`} />}
      <Value name="Average reply" value={latency === null ? '–' : `${measure(latency)} ms`} />
      <Value name="Errors" value={String(errors)} color={errors > 0 ? colors.danger : undefined} />
      <Value
        name="Battery"
        value={battery ? `${measure(battery.voltage, 2)} V, ${powerStatus(battery).label}` : '–'}
        color={battery ? powerStatus(battery).color : undefined}
      />
      <Value name="Top speed" value={step ? `${maxSpeed} (${step.label})` : String(maxSpeed)} />
      <Caption style={styles.caption}>
        Raw speed caps: {TOP_SPEEDS.map(({ label, value }) => `${label} ${value}`).join(', ')}, of 255.
      </Caption>
    </View>
  );
}

const AXES: Record<number, string> = { 1: 'X axis', 2: 'Y axis', 3: 'X and Y axes' }; // doc 04 §8.3

function Sensors() {
  const sample = useRuntimeSnapshot(snapshot => snapshot.latestSample);
  const bumps = useRuntimeSnapshot(snapshot => snapshot.collisionCount);
  const last = useRuntimeSnapshot(snapshot => snapshot.lastCollision);
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');

  return (
    <View style={[styles.block, styles.sensors]}>
      {!sample && ready && <Small style={styles.gap}>No sensor data yet.</Small>}
      <View style={styles.row}>
        <Label style={styles.name}>Sensors</Label>
        {['X', 'Y', 'Z'].map(axis => <Label key={axis} style={styles.axis}>{axis}</Label>)}
        <Text style={styles.unit} />
      </View>
      <Reading name="Position" values={[measure(sample?.locatorX), measure(sample?.locatorY)]} unit="cm" />
      <Reading name="Velocity" values={[measure(sample?.vx), measure(sample?.vy)]} unit="mm/s" />
      <Reading name="Acceleration" values={[sample?.ax, sample?.ay, sample?.az].map(g => measure(g, 2))} unit="g" />
      <Reading name="Yaw" values={[measure(sample?.yaw)]} unit="°" />
      <Reading name="Bumps" values={[String(bumps)]} unit="" />
      {last && (
        <>
          <Reading name="Last bump" values={[last.ax, last.ay, last.az].map(g => measure(g, 2))} unit="g" />
          <Small style={styles.gap}>
            {AXES[last.axes] ?? 'Unknown axis'}, speed {last.speed}, strength {last.magX} X, {last.magY} Y
          </Small>
        </>
      )}
    </View>
  );
}

/** A name and up to three columns of figures, for the sensor table and the planners' numbers. */
function Reading({ name, values, unit }: { name: string; values: readonly string[]; unit: string }) {
  // One figure reads as a fact, at the right; columns are for X / Y / Z and pairs.
  if (values.length === 1) return <Value name={name} value={unit ? `${values[0]} ${unit}`.replace(' °', '°') : values[0] ?? ''} />;
  const [x = '', y = '', z = ''] = values;
  return (
    <View accessible accessibilityLabel={`${name} ${values.filter(Boolean).join(', ')} ${unit}`} style={styles.row}>
      <Text maxFontSizeMultiplier={1.15} style={styles.name}>{name}</Text>
      {[x, y, z].map((value, axis) => (
        <Text key={axis} maxFontSizeMultiplier={1.15} numberOfLines={1} style={styles.value}>{value}</Text>
      ))}
      <Text maxFontSizeMultiplier={1.15} style={styles.unit}>{unit}</Text>
    </View>
  );
}

/** One fact: its name at the left, the value at the right. */
function Value({ name, value, color }: { name: string; value: string; color?: string }) {
  return (
    <View accessible accessibilityLabel={`${name} ${value}`} style={styles.row}>
      <Text maxFontSizeMultiplier={1.15} style={styles.name}>{name}</Text>
      <Text maxFontSizeMultiplier={1.15} numberOfLines={1} style={[styles.wide, color !== undefined && { color }]}>{value}</Text>
    </View>
  );
}

/** Why a Phase 9 model is unavailable or was turned off; nothing while all is well. */
function Models() {
  const notice = useRuntimeSnapshot(snapshot => snapshot.mlNotice);
  if (!notice) return null;
  return (
    <>
      <SectionHeading>Models</SectionHeading>
      <Body accessible color={colors.warning} style={styles.text}>{notice}</Body>
    </>
  );
}

/** Assisted driving (doc 20 §6): which parameters it predicts with, what it last did, or why it is off. */
function Assist() {
  const on = useRuntimeSnapshot(snapshot => snapshot.assistedDriving);
  const model = useRuntimeSnapshot(snapshot => snapshot.assistModel);
  const intervention = useRuntimeSnapshot(snapshot => snapshot.assistIntervention);
  const notice = useRuntimeSnapshot(snapshot => snapshot.assistNotice);
  if (!on && !notice) return null;
  return (
    <>
      <SectionHeading>Assisted driving</SectionHeading>
      <View accessible style={styles.block}>
        <Value name="State" value={on ? `On, ${model === 'learned' ? 'learned dynamics' : 'typical dynamics'}` : 'Off'} />
        {on && <Value name="Last" value={intervention ?? '–'} />}
        {notice && <Small color={colors.warning} style={styles.gap}>{notice}</Small>}
      </View>
    </>
  );
}

/** Doc 21 corrector: whether it corrects or uses raw odometry, its bias estimate and the last wall re-anchor. */
function Localization() {
  const on = useRuntimeSnapshot(snapshot => snapshot.betterLocalization);
  const state = useRuntimeSnapshot(snapshot => snapshot.localization);
  if (!on) return null;
  const status = !state ? 'Starts the next time BB-8 is at home (baseline map only)'
    : state.active ? 'Correcting' : `Raw odometry (${state.contacts < 6 ? 'too few bumps yet' : 'bumps do not agree on square walls'})`;
  const inliers = state?.inlierFraction == null ? '–' : `${Math.round(100 * state.inlierFraction)}%`;
  return (
    <>
      <SectionHeading>Localization</SectionHeading>
      <View accessible style={styles.block}>
        <Small style={styles.gap}>{status}</Small>
        {state && (
          <>
            <Value name="Turn bias" value={`${measure(100 * state.bias, 2)}%`} />
            <Value name="Heading fix" value={`${measure(state.headingCorrectionRad * 180 / Math.PI, 1)}°`} />
            <Value name="Bumps" value={`${state.contacts}, ${inliers} agree`} />
            <Value name="Bump direction error" value={`${measure(state.sigmaDeg, 1)}°`} />
            <Value name="Walls" value={`${state.walls}, ${state.establishedWalls} fixed`} />
            <Value name="Wall re-anchors" value={String(state.reanchors)} />
            <Value name="Last re-anchor" value={state.lastReanchorM === null ? '–' : `${measure(100 * state.lastReanchorM, 1)} cm`} />
          </>
        )}
      </View>
    </>
  );
}

const seconds = (value: number | null | undefined) => (value == null || !Number.isFinite(value) ? '–' : measure(value));

/** One scored alternative of the latest decision and its parts (13B): why it won or lost. */
function Candidate({ rank, candidate: c }: { rank: number; candidate: Phase10TopCandidateSummary }) {
  const dropped = c.dropReason && c.dropReason !== 'kept';
  const parts = [
    `gain ${c.infoGain === undefined ? '–' : measure(c.infoGain, 2)}`,
    `cost ${seconds(c.travelTimeS)} s`,
    `home ${seconds(c.homeCostS)} s`,
    `margin ${seconds(c.returnMarginS)} s`,
    `risk ${c.risk === undefined ? '–' : measure(c.risk, 2)}`,
  ].join(', ');
  return (
    <View accessible accessibilityLabel={`${dropped ? `Dropped, ${c.dropReason}` : `Option ${rank}`}: ${c.action}, score ${measure(c.score, 2)}, ${parts}`}>
      <Value name={dropped ? `Dropped: ${c.action} (${c.dropReason})` : `${rank}. ${c.action}`} value={`score ${measure(c.score, 2)}`} />
      <Caption style={styles.parts}>{parts}</Caption>
    </View>
  );
}

/** Phase 10 autonomy (doc 23, 13B in doc 09): intent, confidence, recovery, return plan and the top alternatives. */
function Phase10() {
  const on = useRuntimeSnapshot(snapshot => snapshot.phase10Autonomy);
  const preview = useRuntimeSnapshot(snapshot => snapshot.spatialPreviewAvailable);
  const state = useRuntimeSnapshot(snapshot => snapshot.phase10);
  if (!on && !state) return null;
  return (
    <>
      <SectionHeading>{preview ? 'Spatial v2 AI preview' : 'Smarter exploring (Phase 10)'}</SectionHeading>
      <View accessible style={styles.block}>
        <Body color={colors.textPrimary} style={styles.gap}>
          {on ? (state ? intentLine(state) : 'Ready. It starts with Explore.') : 'Off'}
        </Body>
        {state && (
          <>
            <Value name="Stage, intent" value={`${state.stage}, ${state.intent}`} />
            {preview && <Value name="Decided by" value={state.usedPolicy ? 'Spatial v2' : 'Rules or guard'} />}
            <Value name="Confidence" value={`${measure(state.confidence * 100)}%`} />
            <Value name="Recovery" value={state.recoveryLevel ? `Level ${state.recoveryLevel}` : 'None'} />
            <Value name="Budget reserve" value={`${measure(state.budgetReserve * 100)}%`} />
            <Value name="Zones left" value={String(state.pendingZones)} />
            <Value name="Arrival" value={ARRIVAL[state.arrivalConfidence]} />
            <Value name="Loop recoveries" value={String(state.loopRecoveries)} />
            <Value
              name="Guesses"
              value={`${plural(state.hypotheses.walls, 'wall')}, ${plural(state.hypotheses.corners, 'corner')}, ${plural(state.hypotheses.openings, 'opening')}`}
            />
            {state.home && (
              <>
                <Label style={styles.sub}>Return plan</Label>
                <Value name="Route" value={state.home.routeMode} />
                <Value
                  name="Time home"
                  value={state.home.etaRawS == null ? '–' : `${seconds(state.home.etaRawS)} s, at most ${seconds(state.home.etaUpperS)} s`}
                />
                <Value name="Time left" value={`${seconds(state.home.remainingS)} s, keeps ${seconds(state.home.reserveS)} s`} />
                {state.returnReason && <Value name="Why home" value={state.returnReason} />}
              </>
            )}
            {(state.topCandidates?.length ?? 0) > 0 && (
              <>
                <Label style={styles.sub}>Last decision</Label>
                {state.topCandidates?.map((candidate, i) => (
                  <Candidate key={`${i}-${candidate.action}`} rank={i + 1} candidate={candidate} />
                ))}
              </>
            )}
          </>
        )}
      </View>
    </>
  );
}

const ARRIVAL = { none: 'Not home', estimated: 'Home, estimated', evidence: 'Home, by the walls' } as const;

function Packets() {
  const live = useRuntimeSnapshot(snapshot => snapshot.diagnostics.recentPackets);
  const [held, setHeld] = useState<readonly PacketTrace[] | null>(null);
  const packets = held ?? live;

  return (
    <>
      <View style={styles.packetsHead}>
        <Heading style={styles.flex}>{packets.length ? `Packets (${packets.length})` : 'Packets'}</Heading>
        {packets.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={held ? 'Resume packets' : 'Hold packets'}
            accessibilityState={{ selected: !!held }}
            onPress={() => setHeld(held ? null : live)}
            style={({ pressed }) => [styles.hold, held && styles.holdOn, pressed && !held && styles.pressed]}
          >
            <Text maxFontSizeMultiplier={maxFontSize.button} style={[type.button, { color: held ? colors.onCream : colors.textPrimary }]}>
              {held ? 'Resume' : 'Hold'}
            </Text>
          </Pressable>
        )}
      </View>
      <View style={styles.block}>
        <Small style={styles.gap}>{packets.length ? (held ? 'Held. Newest first.' : 'Newest first.') : 'Nothing sent or received yet.'}</Small>
        {packets.map((packet, index) => <Packet key={index} packet={packet} />).reverse()}
      </View>
    </>
  );
}

function Packet({ packet: { dir, hex, rttMs } }: { packet: PacketTrace }) {
  const sent = dir === 'tx';
  return (
    <View style={styles.packet}>
      <Text maxFontSizeMultiplier={1.15} style={[styles.direction, sent && styles.sent]}>{sent ? 'TX' : 'RX'}</Text>
      <Text maxFontSizeMultiplier={1.15} selectable style={styles.hex}>{hex}</Text>
      {rttMs !== undefined && <Text maxFontSizeMultiplier={1.15} style={styles.rtt}>{measure(rttMs)} ms</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: space.lg },
  block: { paddingHorizontal: EDGE },
  sensors: { marginTop: space.lg },
  note: { paddingHorizontal: EDGE },
  text: { paddingHorizontal: EDGE },
  gap: { marginBottom: space.xs },
  caption: { marginTop: space.xs },
  sub: { marginTop: space.md, marginBottom: space.xxs },
  parts: { marginBottom: space.xs },
  row: { flexDirection: 'row', alignItems: 'baseline', paddingVertical: 3 },
  name: { ...type.small, flex: 1, color: colors.textSecondary },
  axis: { width: 56, textAlign: 'right' },
  value: { ...type.body, width: 56, color: colors.cream, textAlign: 'right', fontVariant: ['tabular-nums'] },
  wide: { ...type.body, flexShrink: 1, color: colors.cream, textAlign: 'right', fontVariant: ['tabular-nums'] },
  unit: { ...type.caption, width: 52, paddingLeft: space.sm, color: colors.textSecondary },
  // A section heading with Hold at its end, so it spaces itself like SectionHeading.
  packetsHead: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: EDGE, marginTop: space.md, marginBottom: space.xxs,
  },
  flex: { flex: 1 },
  hold: {
    minHeight: control.height, minWidth: 72, paddingHorizontal: space.md, alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.control, borderWidth: 1, borderColor: colors.stroke, backgroundColor: colors.raised,
  },
  holdOn: { backgroundColor: colors.cream, borderColor: colors.cream },
  pressed: { backgroundColor: colors.raisedHigh },
  packet: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm, paddingVertical: 3 },
  direction: {
    ...type.caption, width: 28, textAlign: 'center', fontFamily: fonts.medium, lineHeight: 18,
    color: colors.textPrimary, backgroundColor: colors.raisedHigh, borderRadius: radius.controlInner, overflow: 'hidden',
  },
  sent: { color: colors.onCream, backgroundColor: colors.cream },
  hex: { flex: 1, color: colors.textPrimary, fontSize: 12, lineHeight: 18, fontFamily: 'monospace' },
  rtt: { ...type.caption, lineHeight: 18, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
});
