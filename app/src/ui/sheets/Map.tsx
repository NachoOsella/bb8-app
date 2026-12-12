import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import type { Phase10Action } from '../../runtime';
import { norm360, thetaRadToHeading } from '../../shared';
import { TapKey } from '../components/Key';
import { MapCanvas, type MapHandle, type MapLayers } from '../components/MapCanvas';
import { MapNotice, Notice } from '../components/MapNotice';
import { PolicySwitch } from '../components/PolicySwitch';
import { Label } from '../components/Type';
import { isCritical, measure, MODES } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { useTap } from '../hooks/useTap';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';

const LAYERS = [
  ['grid', 'Grid'], ['path', 'Path'], ['bumps', 'Bumps'], ['frontiers', 'Frontiers'], ['particles', 'Cloud'], ['hypotheses', 'Guesses'],
] as const;

/** Where BB-8 is, in meters, led by how sure the map is when the mapper scores that. Heading is clockwise from the way it faced at home, as on the aim dial. */
export function MapSubtitle() {
  const lost = useRuntimeSnapshot(snapshot => snapshot.slamLost);
  const confidence = useRuntimeSnapshot(({ mapConfidence }) => measure(mapConfidence != null ? mapConfidence * 100 : null));
  const scored = useRuntimeSnapshot(({ mapConfidence, slamLost }) => mapConfidence !== null || slamLost);
  const x = useRuntimeSnapshot(({ pose }) => measure(pose?.x, 2));
  const y = useRuntimeSnapshot(({ pose }) => measure(pose?.y, 2));
  const heading = useRuntimeSnapshot(({ pose }) => measure(pose && norm360(Math.round(thetaRadToHeading(pose.theta)))));
  const place = `X ${x}, Y ${y} meters, heading ${heading} degrees`;
  const sure = lost ? 'Position lost, last estimate' : `Position ${confidence} percent sure,`;
  return (
    <Text
      accessibilityLabel={scored ? `${sure} ${place}` : `BB-8 is at ${place}`}
      maxFontSizeMultiplier={1.3}
      numberOfLines={1}
      style={styles.pose}
    >
      {scored ? (
        <>
          {/* First, so that running out of room never hides it. */}
          <Text style={lost ? styles.lost : styles.sure}>{lost ? 'Lost' : `${confidence}%`}</Text>
          {'   '}X {x}{'   '}Y {y}{'   '}{heading}°
        </>
      ) : (
        <>X {x} m{'   '}Y {y} m{'   '}{heading}°</>
      )}
    </Text>
  );
}

/** A question about the map, asked over it and answered with the keys below: a dialog would cover STOP. */
type Question = { kind: 'clear' } | { kind: 'go'; x: number; y: number; state: 'occupied' | 'unknown' };

const QUESTIONS = {
  occupied: 'That spot is occupied — go anyway?',
  unknown: 'That spot is unexplored — go anyway?',
} as const;
const CELL_NAMES = { free: 'Free', occupied: 'Wall', unknown: 'Unknown' } as const;
const REPLY_SHOWN_MS = 3000;
const THERE_M = 0.15; // as close as BB-8 gets to a target
const CHECK_MODELS_AFTER_MS = 500; // after the sheet has opened: validating the models takes a moment

export function MapBody({ onOpenRooms }: { onOpenRooms: () => void }) {
  const runtime = useRuntime();
  const map = useRef<MapHandle>(null);
  const [following, setFollowing] = useState(true);
  const [layers, setLayers] = useState<MapLayers>({
    grid: true, path: true, bumps: true, frontiers: true, particles: true, hypotheses: true,
  });
  const [question, setQuestion] = useState<Question | null>(null);
  const [reply, setReply] = useState<{ text: string } | null>(null);
  const hasParticles = useRuntimeSnapshot(snapshot => snapshot.mapParticles !== null);
  const hasGuesses = useRuntimeSnapshot(snapshot => snapshot.phase10?.hypothesisGeometry !== undefined);
  const lifted = useRuntimeSnapshot(snapshot => snapshot.lifted);
  const asked = lifted && question?.kind === 'go' ? null : question; // it cannot go anywhere now
  const spot = asked?.kind === 'go' ? asked : null;
  const clearing = asked?.kind === 'clear';
  const asking = useMemo(() => (spot ? [spot.x, spot.y] as const : null), [spot]);
  const stopFollowing = useCallback(() => setFollowing(false), []);
  const answered = useCallback(() => setQuestion(null), []);

  // The Classic / RL switch appears only once both models validate; loaded on first open, never at start.
  useEffect(() => {
    const timer = setTimeout(() => runtime.checkExplorePolicy(), CHECK_MODELS_AFTER_MS);
    return () => clearTimeout(timer);
  }, [runtime]);

  useEffect(() => {
    if (!reply) return;
    const timer = setTimeout(() => setReply(null), REPLY_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [reply]);

  /** Hands the wheel to BB-8, and says so if it will not take it. */
  const begin = useCallback((start: () => void, failure: string) => {
    const before = runtime.getSnapshot();
    start();
    const { mode, lifted: held, battery, lastReanchorAtMs } = runtime.getSnapshot();
    const took = mode !== 'manual' || lastReanchorAtMs !== before.lastReanchorAtMs; // or it was home already
    // MapNotice already says what to do about a lifted BB-8.
    setReply(took || held ? null : { text: isCritical(battery) ? 'Battery critical — charge BB-8 first' : failure });
  }, [runtime]);

  const goTo = useCallback((x: number, y: number) => {
    const { pose } = runtime.getSnapshot();
    if (pose && Math.hypot(x - pose.x, y - pose.y) < THERE_M) setReply({ text: 'BB-8 is already there' });
    else begin(() => runtime.goTo(x, y), 'BB-8 sees no way to that spot');
  }, [runtime, begin]);

  const tapped = useCallback((x: number, y: number) => {
    setQuestion(null);
    if (clearing) return; // a tap off the question is a no
    const cell = runtime.inspectCell(x, y);
    if (!cell) return;
    if (cell.state === 'free' || runtime.getSnapshot().lifted) goTo(x, y);
    else setQuestion({ kind: 'go', x, y, state: cell.state });
  }, [runtime, clearing, goTo]);

  const held = useCallback((x: number, y: number) => {
    const cell = runtime.inspectCell(x, y);
    if (!cell) return;
    const sign = cell.logOdds >= 0.005 ? '+' : '';
    setReply({
      text: `${CELL_NAMES[cell.state]} · L ${sign}${measure(cell.logOdds, 2)} (${Math.round(cell.probability * 100)}%)`,
    });
  }, [runtime]);

  return (
    <View style={styles.body}>
      <View style={styles.map}>
        <MapCanvas
          ref={map} layers={layers} following={following} asking={asking}
          onPan={stopFollowing} onTap={tapped} onLongPress={held}
        />
        {asked
          ? <Notice text={asked.kind === 'clear' ? 'Clear the map and make this spot home?' : QUESTIONS[asked.state]} />
          : <MapNotice reply={reply?.text ?? null} />}
        <View pointerEvents="box-none" style={styles.over}>
          <View pointerEvents="box-none" style={styles.chips}>
            {LAYERS.filter(([layer]) => (layer !== 'particles' || hasParticles) && (layer !== 'hypotheses' || hasGuesses)).map(([layer, label]) => (
              <Chip
                key={layer}
                label={label}
                on={layers[layer]}
                onPress={() => setLayers(current => ({ ...current, [layer]: !current[layer] }))}
              />
            ))}
            <View style={styles.apart}>
              <Chip label="Rooms" accessibilityLabel="Save or load a room's map" onPress={onOpenRooms} />
            </View>
            <Chip label="Clear" accessibilityLabel="Clear the map" onPress={() => setQuestion({ kind: 'clear' })} />
          </View>
          <ModeBadge />
          <Phase10Hud />
        </View>
      </View>
      <View style={styles.keys}>
        {/* A question borrows only the upper row, so the map under it keeps its size. */}
        <View style={styles.row}>
          {clearing ? (
            <>
              <TapKey label="Keep map" onPress={answered} />
              <TapKey
                label="Clear map"
                onPress={() => {
                  runtime.resetMap();
                  answered();
                }}
              />
            </>
          ) : spot ? (
            <>
              <TapKey label="Cancel" accessibilityLabel="Do not go there" onPress={answered} />
              <TapKey
                label="Go anyway"
                onPress={() => {
                  answered();
                  goTo(spot.x, spot.y);
                }}
              />
            </>
          ) : <ModeKeys begin={begin} />}
        </View>
        <View style={styles.row}>
          <TapKey
            label="I’m at home"
            accessibilityHint="Put BB-8 on its starting spot, facing the same way, before pressing"
            latched={lifted || undefined}
            onPress={() => runtime.reanchorHome()}
          />
          <TapKey
            label="Follow"
            accessibilityLabel="Follow BB-8"
            latched={following}
            onPress={() => setFollowing(current => !current)}
          />
          <TapKey
            label="Fit"
            accessibilityLabel="Show the whole map"
            onPress={() => {
              stopFollowing();
              map.current?.fit();
            }}
          />
        </View>
      </View>
    </View>
  );
}

/** Pressing the lit one gives the wheel back; pressing another changes what BB-8 does. */
function ModeKeys({ begin }: { begin: (start: () => void, failure: string) => void }) {
  const runtime = useRuntime();
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  const exploring = mode === 'explore' || mode === 'wallFollow' || mode === 'relocalize';
  const returning = mode === 'returnHome';
  const rlAvailable = useRuntimeSnapshot(snapshot => snapshot.rlAvailable === true && !snapshot.phase10Autonomy);
  const spatialPreview = useRuntimeSnapshot(snapshot => snapshot.spatialPreviewAvailable && snapshot.phase10Autonomy);
  const end = () => void runtime.stopAutonomy();

  return (
    <>
      <TapKey
        label={spatialPreview ? 'Explore (AI preview)' : 'Explore'}
        accessibilityHint={exploring ? undefined : 'BB-8 maps the room by itself until you stop it or touch the joystick'}
        latched={exploring}
        onPress={exploring ? end : () => begin(() => runtime.startExplore(), 'BB-8 cannot explore right now')}
      />
      {rlAvailable && <PolicySwitch />}
      <TapKey
        label="Return home"
        latched={returning}
        onPress={returning ? end : () => begin(() => runtime.returnHome(), 'BB-8 sees no way home')}
      />
      {mode === 'goTo' && <TapKey label="Cancel go-to" latched onPress={end} />}
    </>
  );
}

const PHASE10_INTENT_LABELS: Record<Phase10Action, string> = {
  TracePerimeter: 'Tracing perimeter',
  InvestigateOpening: 'Investigating opening',
  ConfirmCorner: 'Confirming corner',
  BridgeWallGap: 'Bridging wall gap',
  ExploreInterior: 'Exploring interior',
  InspectObstacle: 'Inspecting obstacle',
  CloseLoop: 'Closing loop',
  RecoverLocalization: 'Recovering position',
  ReturnToZone: 'Returning to zone',
  ReturnHome: 'Returning home',
};

const CUE_SHOWN_MS = 4000;

/** The last cue BB-8 reacted to (13B), for a few seconds after it happened. */
function useCueLine(): string | null {
  const cue = useRuntimeSnapshot(snapshot => snapshot.autonomyCue);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!cue) return;
    setShown(cue.text);
    const timer = setTimeout(() => setShown(null), CUE_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [cue]);
  return shown;
}

/**
 * Phase 10 HUD strip (doc 23, 13B in doc 09): the intent line (what BB-8 is doing and why), the cue
 * it last reacted to, then confidence, pending zones, target and arrival support.
 */
function Phase10Hud() {
  const phase10 = useRuntimeSnapshot(snapshot => snapshot.phase10);
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  const cueLine = useCueLine();
  if (!phase10) return null;
  if (mode === 'manual' && phase10.arrivalConfidence === 'none') return null;

  const intentText = mode === 'manual' ? 'Stopped'
    : phase10.intentSummary ?? (phase10.intent === 'ReturnHome' && phase10.returnRouteMode
      ? `${PHASE10_INTENT_LABELS[phase10.intent]} (${phase10.returnRouteMode})`
      : PHASE10_INTENT_LABELS[phase10.intent]);
  const confPct = `${Math.round(phase10.confidence * 100)}%`;
  const targetText = phase10.nextTarget
    ? `Target ${measure(phase10.nextTarget[0], 2)}, ${measure(phase10.nextTarget[1], 2)} m`
    : null;
  const zonesText = phase10.pendingZones > 0
    ? `${phase10.pendingZones} zone${phase10.pendingZones === 1 ? '' : 's'} pending`
    : 'No pending zones';
  const arrivalText = phase10.arrivalConfidence === 'evidence'
    ? 'Home · evidence'
    : phase10.arrivalConfidence === 'estimated'
      ? 'Home · estimated'
      : null;

  return (
    <View
      pointerEvents="none"
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={`${intentText}${cueLine ? `, ${cueLine}` : ''}, confidence ${confPct}, ${zonesText}${arrivalText ? `, ${arrivalText}` : ''}`}
      style={styles.p10Hud}
    >
      <View style={styles.p10Row}>
        <Text maxFontSizeMultiplier={1.2} style={styles.p10Intent}>{intentText}</Text>
        <Text maxFontSizeMultiplier={1.2} style={[styles.p10Conf, phase10.confidence < 0.48 && styles.p10Warn]}>
          Conf {confPct}
        </Text>
      </View>
      {cueLine && <Text maxFontSizeMultiplier={1.2} style={styles.p10Cue}>{cueLine}</Text>}
      <View style={styles.p10Row}>
        <Text maxFontSizeMultiplier={1.2} style={styles.p10Meta}>{zonesText}</Text>
        {targetText && <Text maxFontSizeMultiplier={1.2} style={styles.p10Meta}>{targetText}</Text>}
        {arrivalText && (
          <Text
            maxFontSizeMultiplier={1.2}
            style={[styles.p10Arrival, phase10.arrivalConfidence === 'evidence' ? styles.p10Evidence : styles.p10Warn]}
          >
            {arrivalText}
          </Text>
        )}
      </View>
    </View>
  );
}

/** What BB-8 is doing by itself. */
function ModeBadge() {
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  if (mode === 'manual') return null;
  return (
    <View pointerEvents="none" accessible accessibilityLiveRegion="polite" accessibilityLabel={MODES[mode].label} style={styles.badge}>
      <View style={styles.pin} />
      <Label color={colors.cream}>{MODES[mode].label}</Label>
    </View>
  );
}

type ChipProps = { label: string; accessibilityLabel?: string; on?: boolean; onPress: () => void };

/** A small button over the map; with `on`, a layer switch. */
function Chip({ label, accessibilityLabel, on, onPress }: ChipProps) {
  const { gesture, pressed, button } = useTap(onPress);
  const toggle = on === undefined ? {} : {
    accessibilityRole: 'switch', accessibilityState: { checked: on }, accessibilityLabel: `${label} layer`,
  } as const;
  return (
    <GestureDetector gesture={gesture}>
      <View {...button} accessibilityLabel={accessibilityLabel} {...toggle} style={styles.chip}>
        <View style={[styles.chipFace, (on === false || pressed) && styles.chipOff]}>
          <Text maxFontSizeMultiplier={1.2} style={[styles.chipText, on === false && styles.chipTextOff]}>{label}</Text>
        </View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  pose: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
  sure: { color: colors.cream, fontFamily: fonts.medium },
  lost: { color: colors.danger, fontFamily: fonts.medium },
  body: { flex: 1 },
  map: { flex: 1 },
  over: { position: 'absolute', top: 0, left: 8, right: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap' },
  apart: { marginLeft: 'auto' },
  chip: { minHeight: touchTarget, minWidth: touchTarget, paddingHorizontal: 2, justifyContent: 'center' },
  chipFace: {
    paddingHorizontal: 10, paddingVertical: 5, alignItems: 'center',
    borderWidth: 1.5, borderColor: colors.line, backgroundColor: colors.panel,
  },
  chipOff: { borderColor: colors.lineDim, backgroundColor: colors.space },
  chipText: { color: colors.white, fontFamily: fonts.medium, fontSize: 13, lineHeight: 18 },
  chipTextOff: { color: colors.muted, textDecorationLine: 'line-through' },
  badge: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 7, marginLeft: 2,
    paddingHorizontal: 10, paddingVertical: 4, borderWidth: 1.5, borderColor: colors.cream, backgroundColor: colors.panel,
  },
  pin: { width: 7, height: 7, backgroundColor: colors.cream },
  p10Hud: {
    alignSelf: 'flex-start', marginLeft: 2, marginTop: 4, gap: 2,
    paddingHorizontal: 10, paddingVertical: 5, borderWidth: 1, borderColor: colors.cyan, backgroundColor: colors.panel,
  },
  p10Row: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  p10Intent: { color: colors.white, fontFamily: fonts.medium, fontSize: 12, lineHeight: 16 },
  p10Conf: { color: colors.cream, fontFamily: fonts.medium, fontSize: 12, lineHeight: 16, fontVariant: ['tabular-nums'] },
  p10Meta: { color: colors.muted, fontFamily: fonts.regular, fontSize: 11, lineHeight: 15, fontVariant: ['tabular-nums'] },
  p10Cue: { color: colors.cyan, fontFamily: fonts.regular, fontSize: 12, lineHeight: 16 },
  p10Arrival: { fontFamily: fonts.medium, fontSize: 11, lineHeight: 15 },
  p10Evidence: { color: colors.cyan },
  p10Warn: { color: colors.warning },
  keys: { gap: space.sm, paddingHorizontal: EDGE, paddingVertical: space.sm },
  row: { flexDirection: 'row', gap: space.sm },
});
