import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import type { PacketTrace, Phase10TopCandidateSummary } from '../../runtime';
import { Key } from '../components/Key';
import { Rail } from '../components/Rail';
import { SpeedTrace, type Trace } from '../components/SpeedTrace';
import { connectionStatus, measure } from '../format';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, fonts, space } from '../theme';

// Runtime refreshes these readings four times a second, so each block selects its own fields.

export function DiagnosticsSubtitle() {
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  const connection = useRuntimeSnapshot(snapshot => snapshot.connection);
  return (
    <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.muted}>
      {device ? device.name ?? 'BB-8' : connectionStatus(connection).label}
    </Text>
  );
}

export function DiagnosticsBody() {
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  const trace = useRef<Trace>([]);
  return (
    <ScrollView>
      {ready && (
        <>
          <SpeedTrace kept={trace} compact={false} />
          <View style={styles.rail}><Rail /></View>
        </>
      )}
      <Sensors />
      <View style={styles.rail}><Rail /></View>
      <Link />
      <View style={styles.rail}><Rail /></View>
      <Models />
      <Assist />
      <Localization />
      <Phase10 />
      <Packets />
    </ScrollView>
  );
}

const AXES: Record<number, string> = { 1: 'X axis', 2: 'Y axis', 3: 'X and Y axes' }; // doc 04 §8.3

function Sensors() {
  const sample = useRuntimeSnapshot(snapshot => snapshot.latestSample);
  const bumps = useRuntimeSnapshot(snapshot => snapshot.collisionCount);
  const last = useRuntimeSnapshot(snapshot => snapshot.lastCollision);
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');

  return (
    <View style={styles.block}>
      {!sample && (
        <Text style={[styles.muted, styles.note]}>{ready ? 'No sensor data yet.' : 'Connect BB-8 to see live readings.'}</Text>
      )}
      <View style={styles.row}>
        <Text style={[styles.name, styles.ink]}>Sensors</Text>
        {['X', 'Y', 'Z'].map(axis => <Text key={axis} style={[styles.value, styles.column]}>{axis}</Text>)}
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
          <Text style={styles.muted}>
            {AXES[last.axes] ?? 'Unknown axis'}, speed {last.speed}, strength {last.magX} X, {last.magY} Y
          </Text>
        </>
      )}
    </View>
  );
}

function Reading({ name, values, unit }: { name: string; values: readonly string[]; unit: string }) {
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

function Link() {
  const latency = useRuntimeSnapshot(snapshot => snapshot.diagnostics.avgLatencyMs);
  const errors = useRuntimeSnapshot(snapshot => snapshot.diagnostics.errorCount);
  return (
    <View style={[styles.block, styles.link]}>
      <View accessible>
        <Text style={styles.muted}>Average reply</Text>
        <Text maxFontSizeMultiplier={1.3} style={styles.big}>{latency === null ? '–' : `${measure(latency)} ms`}</Text>
      </View>
      <View accessible style={styles.right}>
        <Text style={styles.muted}>Errors</Text>
        <Text maxFontSizeMultiplier={1.3} style={[styles.big, errors > 0 && styles.error]}>{errors}</Text>
      </View>
    </View>
  );
}

/** Why a Phase 9 model is unavailable or was turned off; nothing while all is well. */
function Models() {
  const notice = useRuntimeSnapshot(snapshot => snapshot.mlNotice);
  if (!notice) return null;
  return (
    <>
      <View accessible style={styles.block}>
        <Text style={styles.ink}>Models</Text>
        <Text style={[styles.muted, styles.warning]}>{notice}</Text>
      </View>
      <View style={styles.rail}><Rail /></View>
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
  const state = on ? `On, ${model === 'learned' ? 'learned dynamics' : 'typical dynamics'}; last: ${intervention ?? '–'}` : 'Off';
  return (
    <>
      <View accessible style={styles.block}>
        <Text style={styles.ink}>Assisted driving</Text>
        <Text style={styles.muted}>{state}</Text>
        {notice && <Text style={[styles.muted, styles.warning]}>{notice}</Text>}
      </View>
      <View style={styles.rail}><Rail /></View>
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
  const inliers = state?.inlierFraction == null ? '–' : `${Math.round(100 * state.inlierFraction)} %`;
  return (
    <>
      <View accessible style={styles.block}>
        <Text style={styles.ink}>Localization</Text>
        <Text style={styles.muted}>{status}</Text>
        {state && (
          <>
            <Reading name="Turn bias" values={[measure(100 * state.bias, 2)]} unit="%" />
            <Reading name="Heading fix" values={[measure(state.headingCorrectionRad * 180 / Math.PI, 1)]} unit="°" />
            <Reading name="Bumps / agree" values={[String(state.contacts), inliers]} unit="" />
            <Reading name="Bump direction error" values={[measure(state.sigmaDeg, 1)]} unit="°" />
            <Reading name="Walls / fixed" values={[String(state.walls), String(state.establishedWalls)]} unit="" />
            <Reading name="Wall re-anchors" values={[String(state.reanchors)]} unit="" />
            <Reading name="Last re-anchor" values={[state.lastReanchorM === null ? '–' : measure(100 * state.lastReanchorM, 1)]} unit="cm" />
          </>
        )}
      </View>
      <View style={styles.rail}><Rail /></View>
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
  ].join(' · ');
  return (
    <View accessible accessibilityLabel={`${dropped ? `Dropped, ${c.dropReason}` : `Option ${rank}`}: ${c.action}, score ${measure(c.score, 2)}, ${parts}`}>
      <Reading name={dropped ? `✕ ${c.action} (${c.dropReason})` : `${rank}. ${c.action}`} values={[measure(c.score, 2)]} unit="score" />
      <Text maxFontSizeMultiplier={1.15} style={[styles.muted, styles.parts]}>{parts}</Text>
    </View>
  );
}

/** Phase 10 autonomy diagnostics (doc 23, 13B in doc 09): intent, confidence, recovery, return plan and the top alternatives. */
function Phase10() {
  const on = useRuntimeSnapshot(snapshot => snapshot.phase10Autonomy);
  const preview = useRuntimeSnapshot(snapshot => snapshot.spatialPreviewAvailable);
  const state = useRuntimeSnapshot(snapshot => snapshot.phase10);
  if (!on && !state) return null;
  return (
    <>
      <View accessible style={styles.block}>
        <Text style={styles.ink}>{preview ? 'Spatial v2 AI preview' : 'Phase 10 autonomy'}</Text>
        <Text style={styles.muted}>{on ? (state ? `${state.stage} · ${state.intent}` : 'Ready (starts on Explore)') : 'Off'}</Text>
        {state && (
          <>
            {preview && <Text style={styles.muted}>Last decision: {state.usedPolicy ? 'Spatial v2' : 'Rules / guard'}</Text>}
            {state.intentSummary && <Text style={styles.muted}>{state.intentSummary}</Text>}
            <Reading name="Confidence" values={[measure(state.confidence * 100)]} unit="%" />
            <Reading name="Recovery level" values={[state.recoveryLevel ? `L${state.recoveryLevel}` : 'none']} unit="" />
            <Reading name="Budget reserve" values={[measure(state.budgetReserve * 100)]} unit="%" />
            <Reading name="Pending zones" values={[String(state.pendingZones)]} unit="" />
            <Reading name="Arrival" values={[state.arrivalConfidence]} unit="" />
            <Reading name="Loop recoveries" values={[String(state.loopRecoveries)]} unit="" />
            <Reading
              name="Hypotheses W/C/O"
              values={[String(state.hypotheses.walls), String(state.hypotheses.corners), String(state.hypotheses.openings)]}
              unit=""
            />
            {state.home && (
              <>
                <Text style={[styles.ink, styles.sub]}>Return plan</Text>
                <Reading name={`Route (${state.home.routeMode})`} values={[seconds(state.home.etaRawS), seconds(state.home.etaUpperS)]} unit="s ETA" />
                <Reading name="Left / reserve" values={[seconds(state.home.remainingS), seconds(state.home.reserveS)]} unit="s" />
                {state.returnReason && <Text style={styles.muted}>Return reason: {state.returnReason}</Text>}
              </>
            )}
            {(state.topCandidates?.length ?? 0) > 0 && (
              <>
                <Text style={[styles.ink, styles.sub]}>Last decision</Text>
                {state.topCandidates?.map((candidate, i) => (
                  <Candidate key={`${i}-${candidate.action}`} rank={i + 1} candidate={candidate} />
                ))}
              </>
            )}
          </>
        )}
      </View>
      <View style={styles.rail}><Rail /></View>
    </>
  );
}

function Packets() {
  const live = useRuntimeSnapshot(snapshot => snapshot.diagnostics.recentPackets);
  const [held, setHeld] = useState<readonly PacketTrace[] | null>(null);
  const packets = held ?? live;

  return (
    <View style={styles.block}>
      <View style={styles.packetsHeader}>
        <View style={styles.packetsTitle}>
          <Text style={styles.ink}>Packets</Text>
          <Text style={styles.muted}>{packets.length ? 'Newest first' : 'Nothing sent or received yet'}</Text>
        </View>
        {packets.length > 0 && (
          <View>
            <Key
              label={held ? 'Resume' : 'Hold'}
              accessibilityLabel={held ? 'Resume packets' : 'Hold packets'}
              latched={!!held}
              onPress={() => setHeld(held ? null : live)}
            />
          </View>
        )}
      </View>
      {packets.map((packet, index) => <Packet key={index} packet={packet} />).reverse()}
    </View>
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
  rail: { paddingHorizontal: EDGE },
  block: { paddingHorizontal: EDGE, paddingVertical: 12 },
  muted: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
  note: { marginBottom: space.sm },
  sub: { marginTop: space.sm, fontSize: 14, lineHeight: 20 },
  parts: { fontSize: 12, lineHeight: 16, marginBottom: space.xs },
  ink: { color: colors.white, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  row: { flexDirection: 'row', alignItems: 'baseline', paddingVertical: 4 },
  name: { flex: 1, color: colors.muted, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20 },
  value: {
    width: 56, color: colors.cream, fontFamily: fonts.medium, fontSize: 15, lineHeight: 20, textAlign: 'right', fontVariant: ['tabular-nums'],
  },
  column: { color: colors.muted },
  unit: { width: 52, paddingLeft: space.sm, color: colors.muted, fontFamily: fonts.regular, fontSize: 13, lineHeight: 20 },
  link: { flexDirection: 'row', justifyContent: 'space-between' },
  right: { alignItems: 'flex-end' },
  big: {
    color: colors.cream, fontFamily: fonts.regular, fontSize: 28, lineHeight: 34,
    fontVariant: ['tabular-nums'],
  },
  error: { color: colors.danger },
  warning: { color: colors.warning },
  packetsHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: space.xs },
  packetsTitle: { flex: 1 },
  packet: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm, paddingVertical: 3 },
  direction: {
    width: 26, textAlign: 'center', fontFamily: fonts.medium, fontSize: 11, lineHeight: 18,
    color: colors.white, backgroundColor: colors.line,
  },
  sent: { color: colors.inkOnCream, backgroundColor: colors.cream },
  hex: { flex: 1, color: colors.text, fontSize: 12, lineHeight: 18, fontFamily: 'monospace' },
  rtt: { color: colors.muted, fontFamily: fonts.regular, fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
});
