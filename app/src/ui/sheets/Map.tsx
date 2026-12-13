import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { norm360, thetaRadToHeading } from '../../shared';
import { Button } from '../components/Button';
import { MAP_BUTTONS_WIDTH, MapButtons } from '../components/MapButtons';
import { MapCanvas, type MapHandle, type MapLayers } from '../components/MapCanvas';
import { MapHud } from '../components/MapHud';
import { MapNotice, type MapReply } from '../components/MapNotice';
import { MapOptions } from '../components/MapOptions';
import { Notice } from '../components/Notice';
import { StageActions } from '../components/StageActions';
import { isCritical, measure, MODES, type DrivingMode } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, maxFontSize, space, type } from '../theme';

/**
 * Nothing: the Map's top bar is its title, the status cluster and Close. Where BB-8 is reads in the
 * pose line at the canvas's bottom; a lost position is a global banner.
 */
export function MapSubtitle() {
  return null;
}

/** A question about the map, asked over it and answered in the action row: a dialog would cover STOP. */
type Question = { kind: 'clear' } | { kind: 'go'; x: number; y: number; state: 'occupied' | 'unknown' };

const QUESTIONS = {
  occupied: 'That spot looks like a wall. Go anyway?',
  unknown: 'That spot is unexplored. Go anyway?',
  clear: 'Clear the map and make this spot home?',
} as const;
const CELL_NAMES = { free: 'Free', occupied: 'Wall', unknown: 'Unknown' } as const;
const REPLY_SHOWN_MS = 3000;
const THERE_M = 0.15; // as close as BB-8 gets to a target
const CHECK_MODELS_AFTER_MS = 500; // after the sheet has opened: validating the models takes a moment
const CANVAS_INSET = 12;

/**
 * Fit keeps the map clear of the buttons on the right, the HUD card at the top (`hud`, its height
 * while it shows) and the pose line at the bottom.
 */
const fitInsets = (hud: number) =>
  ({ top: CANVAS_INSET + hud + 8, right: CANVAS_INSET + MAP_BUTTONS_WIDTH + 12, bottom: 44, left: CANVAS_INSET + 8 }) as const;

const ALL_LAYERS: MapLayers = { grid: true, path: true, bumps: true, frontiers: true, particles: true, hypotheses: true };

/**
 * The Map sheet: the canvas is the stage, with the HUD card top left, Follow / Fit / More top right,
 * toasts and the pose line at the bottom, and Map options over it on More. The action row under it
 * starts and stops what BB-8 does by itself, or answers the question asked over the map.
 */
export function MapBody({ onOpenRooms }: { onOpenRooms: () => void }) {
  const runtime = useRuntime();
  const map = useRef<MapHandle>(null);
  const [following, setFollowing] = useState(true);
  const [layers, setLayers] = useState<MapLayers>(ALL_LAYERS);
  const [question, setQuestion] = useState<Question | null>(null);
  const [reply, setReply] = useState<MapReply | null>(null);
  const [options, setOptions] = useState(false);
  const [hud, setHud] = useState(0);
  const insets = useMemo(() => fitInsets(hud), [hud]);
  const lifted = useRuntimeSnapshot(snapshot => snapshot.lifted);
  const asked = lifted && question?.kind === 'go' ? null : question; // it cannot go anywhere now
  const spot = asked?.kind === 'go' ? asked : null;
  const clearing = asked?.kind === 'clear';
  const asking = useMemo(() => (spot ? [spot.x, spot.y] as const : null), [spot]);
  const stopFollowing = useCallback(() => setFollowing(false), []);
  const answered = useCallback(() => setQuestion(null), []);
  const closeOptions = useCallback(() => setOptions(false), []);

  // Explore with Classic / RL appears only once both models validate; loaded on first open, never at start.
  useEffect(() => {
    const timer = setTimeout(() => runtime.checkExplorePolicy(), CHECK_MODELS_AFTER_MS);
    return () => clearTimeout(timer);
  }, [runtime]);

  // An empty map says how to start one, once per open.
  useEffect(() => {
    if (runtime.getSnapshot().mapPath.length < 2) setReply({ text: 'Drive or tap Explore to start a map' });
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
    // The lifted banner already says what to do about a lifted BB-8.
    if (took || held) setReply(null);
    else setReply(isCritical(battery)
      ? { text: 'Battery critical: charge BB-8 first', severity: 'warning' }
      : { text: failure, severity: 'warning' });
  }, [runtime]);

  const goTo = useCallback((x: number, y: number) => {
    const { pose } = runtime.getSnapshot();
    if (pose && Math.hypot(x - pose.x, y - pose.y) < THERE_M) setReply({ text: 'BB-8 is already there' });
    else begin(() => runtime.goTo(x, y), 'No way to that spot');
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
      text: `${CELL_NAMES[cell.state]}: ${Math.round(cell.probability * 100)}% chance of a wall, L ${sign}${measure(cell.logOdds, 2)}`,
    });
  }, [runtime]);

  const toggleLayer = useCallback((layer: keyof MapLayers) => {
    setLayers(current => ({ ...current, [layer]: !current[layer] }));
  }, []);

  return (
    <View style={styles.body}>
      <View style={styles.canvas}>
        <MapCanvas
          ref={map} layers={layers} following={following} asking={asking} fitInsets={insets}
          onPan={stopFollowing} onTap={tapped} onLongPress={held}
        />
        <View pointerEvents="box-none" style={styles.top}>
          <View pointerEvents="box-none" style={styles.hud}>
            <View pointerEvents="box-none" onLayout={event => setHud(Math.round(event.nativeEvent.layout.height))}>
              <MapHud />
            </View>
          </View>
          <MapButtons
            following={following}
            onFollow={() => setFollowing(current => !current)}
            onFit={() => {
              stopFollowing();
              map.current?.fit();
            }}
            onMore={() => {
              setQuestion(null);
              setOptions(true);
            }}
          />
        </View>
        <View pointerEvents="none" style={styles.bottom}>
          {asked
            ? <Notice severity="info" text={asked.kind === 'clear' ? QUESTIONS.clear : QUESTIONS[asked.state]} />
            : (
              <>
                <MapNotice reply={reply} />
                <PoseLine />
              </>
            )}
        </View>
        {options && (
          <MapOptions
            layers={layers}
            onLayer={toggleLayer}
            onRooms={() => {
              closeOptions();
              onOpenRooms();
            }}
            onAtHome={() => {
              closeOptions();
              runtime.reanchorHome();
            }}
            onTour={() => {
              closeOptions();
              begin(() => runtime.startTour(), 'Map some floor first, then tour');
            }}
            onClearMap={() => {
              closeOptions();
              setQuestion({ kind: 'clear' });
            }}
            onDone={closeOptions}
          />
        )}
      </View>
      <StageActions>
        {clearing ? (
          <>
            <Button label="Keep map" onPress={answered} style={styles.key} />
            <Button
              label="Clear map"
              variant="danger"
              onPress={() => {
                runtime.resetMap();
                answered();
              }}
              style={styles.key}
            />
          </>
        ) : spot ? (
          <>
            <Button label="Cancel" accessibilityLabel="Do not go there" onPress={answered} style={styles.key} />
            <Button
              label="Go anyway"
              variant="primary"
              onPress={() => {
                answered();
                goTo(spot.x, spot.y);
              }}
              style={styles.key}
            />
          </>
        ) : <ModeKeys begin={begin} />}
      </StageActions>
    </View>
  );
}

/**
 * What BB-8 can do by itself. Idle: Explore (the primary), Patrol, Go home. While one runs, its key
 * reads what pressing it does and is lit (cream), as on Drive's task card, and Go home stays beside
 * it, one tap away.
 */
function ModeKeys({ begin }: { begin: (start: () => void, failure: string) => void }) {
  const runtime = useRuntime();
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  const spatialPreview = useRuntimeSnapshot(snapshot => snapshot.spatialPreviewAvailable && snapshot.phase10Autonomy);
  const goHome = (
    <Button
      label="Go home"
      accessibilityLabel="Return home"
      accessibilityHint="BB-8 drives back to its home spot"
      onPress={() => begin(() => runtime.returnHome(), 'No way home')}
      style={styles.key}
    />
  );
  // Lit while it runs, named as on Drive's task card.
  const running = (driving: DrivingMode) => (
    <Button
      label={MODES[driving].stop}
      accessibilityLabel={MODES[driving].stopAccessibility}
      variant="primary"
      selected
      onPress={() => void (driving === 'patrol' ? runtime.stopPatrol() : runtime.stopAutonomy())}
      style={styles.key}
    />
  );

  switch (mode) {
    case 'returnHome':
      return running(mode);
    case 'manual':
      return (
        <>
          <Button
            label={spatialPreview ? 'Explore (AI)' : 'Explore'}
            variant="primary"
            accessibilityLabel={spatialPreview ? 'Explore with the Spatial v2 AI preview' : undefined}
            accessibilityHint="BB-8 maps the room by itself until you stop it or touch the joystick"
            onPress={() => begin(() => runtime.startExplore(), 'Can’t explore right now')}
            style={styles.key}
          />
          <Button
            label="Patrol"
            accessibilityLabel="Start patrol"
            accessibilityHint="BB-8 wanders by itself until you stop it or touch the joystick"
            onPress={() => begin(() => runtime.startPatrol(), 'Can’t patrol right now')}
            style={styles.key}
          />
          {goHome}
        </>
      );
    default:
      return <>{running(mode)}{goHome}</>;
  }
}

/**
 * Where BB-8 is, small and muted at the canvas's bottom: how sure the map is (only when the mapper
 * scores it, "Lost" in the danger color), meters from home, and the heading, clockwise from the way
 * it faced at home, as on the aim dial.
 */
function PoseLine() {
  const lost = useRuntimeSnapshot(snapshot => snapshot.slamLost);
  const confidence = useRuntimeSnapshot(({ mapConfidence }) => (mapConfidence != null ? Math.round(mapConfidence * 100) : null));
  const known = useRuntimeSnapshot(({ pose }) => pose !== null);
  const x = useRuntimeSnapshot(({ pose }) => measure(pose?.x, 2));
  const y = useRuntimeSnapshot(({ pose }) => measure(pose?.y, 2));
  const heading = useRuntimeSnapshot(({ pose }) => measure(pose && norm360(Math.round(thetaRadToHeading(pose.theta)))));
  if (!known) return null;
  const place = `${x}, ${y} m · ${heading}°`;
  const sure = lost ? 'Lost' : confidence !== null ? `${confidence}% sure` : null;
  const lead = lost ? 'Position lost, last estimate' : sure ? `Position ${confidence} percent sure,` : 'BB-8 is at';
  return (
    <View accessible accessibilityLabel={`${lead} ${x}, ${y} meters, heading ${heading} degrees`} style={styles.pose}>
      <Text maxFontSizeMultiplier={maxFontSize.small} numberOfLines={1} style={[type.caption, styles.poseText]}>
        {/* First, so that running out of room never hides it. */}
        {sure && <Text style={lost ? styles.lost : undefined}>{sure}{' · '}</Text>}
        {place}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { flex: 1 },
  canvas: { flex: 1, backgroundColor: colors.mapUnknown },
  top: {
    position: 'absolute', top: CANVAS_INSET, left: CANVAS_INSET, right: CANVAS_INSET,
    flexDirection: 'row', alignItems: 'flex-start', gap: space.sm,
  },
  hud: { flex: 1, alignItems: 'flex-start' },
  bottom: { position: 'absolute', left: CANVAS_INSET, right: CANVAS_INSET, bottom: space.sm, gap: space.sm },
  pose: { alignSelf: 'flex-start', paddingHorizontal: 6, paddingVertical: 2, backgroundColor: colors.mapUnknown },
  poseText: { color: colors.textSecondary },
  lost: { color: colors.danger, fontFamily: type.label.fontFamily },
  key: { flex: 1 },
});
