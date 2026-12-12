import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { Rgb } from '../../runtime';
import { Button } from '../components/Button';
import { ColorPicker } from '../components/ColorPicker';
import { ListRow } from '../components/ListRow';
import { SectionHeading } from '../components/SectionHeading';
import { SteeringSwitch } from '../components/SteeringSwitch';
import { ToggleRow } from '../components/ToggleRow';
import { Body, Heading, Small } from '../components/Type';
import { measure, plural } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, EDGE, maxFontSize, space, stroke, type } from '../theme';
import { moodWord } from './Personality';
import type { SheetName } from './Sheet';

/** The Menu's context line: which robot, and its battery voltage (the top bar shows only the word). */
export function SetupSubtitle() {
  const name = useRuntimeSnapshot(snapshot => snapshot.connectedDevice?.name ?? null);
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  const voltage = useRuntimeSnapshot(snapshot => snapshot.battery?.voltage ?? null);
  if (!ready) return null;
  const robot = name ?? 'BB-8';
  return (
    <Small numberOfLines={1}>
      {voltage === null ? robot : `${robot}, battery at ${measure(voltage, 2)} V`}
    </Small>
  );
}

type Props = { onOpen: (sheet: SheetName) => void; onClose: () => void };

/**
 * The Menu (ia.md §6.10): everything that is set rather than done. With a robot: driving, lights,
 * the ways to Personality, Stats and Diagnostics, the folded experiments, and Disconnect at the
 * bottom. Without one, only Stats and Diagnostics. Rows, not buttons: it scrolls.
 */
export function SetupBody({ onOpen, onClose }: Props) {
  const runtime = useRuntime();
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  const [confirming, setConfirming] = useState(false);

  // The Stats row shows how many recordings there are.
  useEffect(() => { void runtime.refreshSessions(); }, [runtime]);

  if (!ready) {
    return (
      <ScrollView overScrollMode="never" contentContainerStyle={styles.content}>
        <View style={styles.firstGroup}>
          <StatsRow onOpen={onOpen} />
          <DiagnosticsRow onOpen={onOpen} />
        </View>
        <Small style={styles.note}>Driving, lights and personality appear here once BB-8 is connected.</Small>
      </ScrollView>
    );
  }

  return (
    <View style={styles.root}>
      <ScrollView overScrollMode="never" contentContainerStyle={styles.content}>
        <SectionHeading first>Driving</SectionHeading>
        <Driving onClose={onClose} />

        <SectionHeading>Lights</SectionHeading>
        <Lights />

        <View style={styles.group}>
          <PersonalityRow onOpen={onOpen} />
          <StatsRow onOpen={onOpen} />
          <DiagnosticsRow onOpen={onOpen} />
        </View>

        <Experimental />

        <View style={styles.group}>
          <Disconnect confirming={confirming} onAsk={() => setConfirming(true)} onClose={onClose} />
        </View>
      </ScrollView>
      {confirming && <DisconnectQuestion onStay={() => setConfirming(false)} onClose={onClose} />}
    </View>
  );
}

function Driving({ onClose }: { onClose: () => void }) {
  const runtime = useRuntime();
  const aligned = useRuntimeSnapshot(snapshot => snapshot.aligned);
  const steering = useRuntimeSnapshot(snapshot => snapshot.steering);
  const followPhone = useRuntimeSnapshot(snapshot => snapshot.followPhone);
  return (
    <>
      <SteeringSwitch />
      <View style={styles.afterTrack}>
        <ListRow
          title={aligned ? 'Re-aim BB-8' : 'Aim BB-8'}
          meta="Closes the menu and starts aiming."
          onPress={() => {
            onClose();
            void runtime.beginAim();
          }}
          accessibilityLabel="Aim BB-8"
        />
        {steering === 'room' && (
          <ToggleRow
            title="Follow my phone"
            description="Up turns as you turn. Off is the Sphero way."
            value={followPhone}
            onChange={on => runtime.setFollowPhone(on)}
          />
        )}
      </View>
    </>
  );
}

function Lights() {
  const runtime = useRuntime();
  const ledColor = useRuntimeSnapshot(snapshot => snapshot.ledColor);
  const tailLight = useRuntimeSnapshot(snapshot => snapshot.tailLight);
  const setColor = useCallback((rgb: Rgb) => runtime.setMainLed(rgb), [runtime]);
  return (
    <>
      <ColorPicker value={ledColor} onChange={setColor} />
      <ToggleRow
        title="Blue tail light"
        description="Marks BB-8's back while driving."
        value={tailLight}
        onChange={on => runtime.setTailLight(on)}
      />
    </>
  );
}

function PersonalityRow({ onOpen }: { onOpen: (sheet: SheetName) => void }) {
  const mood = useRuntimeSnapshot(snapshot => moodWord(snapshot.mood));
  return (
    <ListRow
      title="Personality"
      value={`Feels ${mood.toLowerCase()}`}
      onPress={() => onOpen('personality')}
      accessibilityLabel="Open Personality"
    />
  );
}

function StatsRow({ onOpen }: { onOpen: (sheet: SheetName) => void }) {
  const count = useRuntimeSnapshot(snapshot => snapshot.sessions.length);
  return (
    <ListRow
      title="Stats"
      value={count ? plural(count, 'recording') : undefined}
      onPress={() => onOpen('sessions')}
      accessibilityLabel="Open Stats"
    />
  );
}

function DiagnosticsRow({ onOpen }: { onOpen: (sheet: SheetName) => void }) {
  const errors = useRuntimeSnapshot(snapshot => snapshot.diagnostics.errorCount);
  return (
    <ListRow
      title="Diagnostics"
      value={errors > 0 ? plural(errors, 'error') : undefined}
      onPress={() => onOpen('diagnostics')}
      accessibilityLabel="Open Diagnostics"
    />
  );
}

/**
 * Research switches, folded: each is off by default and none is needed to drive. The folded row says
 * how many are on, and in the warning color when one has a notice.
 */
function Experimental() {
  const runtime = useRuntime();
  const predicted = useRuntimeSnapshot(snapshot => snapshot.predictedWalls);
  const mlNotice = useRuntimeSnapshot(snapshot => snapshot.mlNotice);
  const assisted = useRuntimeSnapshot(snapshot => snapshot.assistedDriving);
  const assistNotice = useRuntimeSnapshot(snapshot => snapshot.assistNotice);
  const better = useRuntimeSnapshot(snapshot => snapshot.betterLocalization);
  const phase10 = useRuntimeSnapshot(snapshot => snapshot.phase10Autonomy);
  // Development builds with the Spatial v2 models turn it on at connect (ADR-047).
  const preview = useRuntimeSnapshot(snapshot => snapshot.spatialPreviewAvailable);
  const [open, setOpen] = useState(false);
  const on = [predicted, assisted, better, phase10].filter(Boolean).length;
  const attention = !!mlNotice || !!assistNotice;

  return (
    <View style={styles.group}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Experimental, ${on ? `${on} on` : 'all off'}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => [styles.fold, pressed && styles.pressed]}
      >
        <View style={styles.foldText}>
          <Body color={colors.textPrimary}>Experimental</Body>
          <Small color={attention ? colors.warning : colors.textSecondary} numberOfLines={1}>
            {attention ? 'A notice needs a look.' : preview ? 'Being tested. The AI preview is on in this build.' : 'Being tested. Off by default.'}
          </Small>
        </View>
        <Body>{on ? `${on} on` : 'All off'}</Body>
        <Text maxFontSizeMultiplier={maxFontSize.body} style={[styles.chevron, open && styles.chevronOpen]}>{'›'}</Text>
      </Pressable>
      {open && (
        <>
          <ToggleRow
            title="Predicted walls"
            description="Hatched walls a model guesses on the map. They never block BB-8."
            value={predicted}
            onChange={value => runtime.setPredictedWalls(value)}
          />
          {mlNotice && <Small color={colors.warning} style={styles.rowNotice}>{mlNotice}</Small>}
          <ToggleRow
            title="Assisted driving"
            description="Slows or bends the stick away from walls on the map, never faster."
            value={assisted}
            onChange={value => runtime.setAssistedDriving(value)}
          />
          {assistNotice && <Small color={colors.warning} style={styles.rowNotice}>{assistNotice}</Small>}
          <ToggleRow
            title="Better return home"
            description="Straightens the map from wall bumps. Starts next time BB-8 is home."
            value={better}
            onChange={value => runtime.setBetterLocalization(value)}
          />
          <ToggleRow
            title={preview ? 'Spatial v2 AI (preview)' : 'Smarter exploring'}
            description={preview
              ? 'Development build only, not checked on a real BB-8. Stops when asked and falls back to rule-based exploring if the model fails. Off is classic Explore.'
              : 'Walls first, remembers zones, plans its way home. Off is classic Explore.'}
            value={phase10}
            onChange={value => runtime.setPhase10Autonomy(value)}
          />
        </>
      )}
    </View>
  );
}

/** What a disconnect now would lose: a user disconnect forgets the live map (Runtime.disconnect). */
function useDisconnectLoss() {
  const recording = useRuntimeSnapshot(snapshot => snapshot.recording);
  // A map not saved as a room: nothing says whether a saved one changed since, so only this counts.
  const unsavedMap = useRuntimeSnapshot(snapshot => snapshot.room === null && snapshot.mapPath.length > 0);
  return { recording, unsavedMap };
}

function Disconnect({ confirming, onAsk, onClose }: { confirming: boolean; onAsk: () => void; onClose: () => void }) {
  const runtime = useRuntime();
  const { recording, unsavedMap } = useDisconnectLoss();
  return (
    <ListRow
      title="Disconnect BB-8"
      color={confirming ? colors.textDisabled : colors.danger}
      chevron={false}
      onPress={() => {
        if (recording || unsavedMap) onAsk();
        else disconnect(runtime, onClose);
      }}
    />
  );
}

/** Asked in place, over the bottom of the Menu, never as a dialog over STOP. */
function DisconnectQuestion({ onStay, onClose }: { onStay: () => void; onClose: () => void }) {
  const runtime = useRuntime();
  const { recording, unsavedMap } = useDisconnectLoss();
  const loss = recording && unsavedMap
    ? 'The recording stops, and this map is not saved to a room, so it will be lost.'
    : unsavedMap
      ? 'This map is not saved to a room, so it will be lost. Save it from Map, More, Rooms.'
      : 'The recording stops here. What it has so far is kept in Stats.';
  return (
    <View accessibilityLiveRegion="polite" style={styles.question}>
      <Heading>Disconnect BB-8?</Heading>
      <Body>{loss}</Body>
      <View style={styles.answers}>
        <Button label="Stay connected" onPress={onStay} style={styles.answer} />
        <Button variant="danger" label="Disconnect" onPress={() => disconnect(runtime, onClose)} style={styles.answer} />
      </View>
    </View>
  );
}

/** Close first: once disconnected, the Menu would otherwise stay up as the offline Menu. */
function disconnect(runtime: ReturnType<typeof useRuntime>, onClose: () => void) {
  onClose();
  void runtime.disconnect();
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { paddingBottom: space.lg },
  firstGroup: { paddingTop: space.sm },
  group: { marginTop: space.lg },
  afterTrack: { marginTop: space.xs },
  note: { paddingHorizontal: EDGE, marginTop: space.lg },
  fold: {
    flexDirection: 'row', alignItems: 'center', gap: space.md,
    minHeight: control.rowHeightTwoLine, paddingHorizontal: EDGE, paddingVertical: space.sm,
  },
  foldText: { flex: 1, gap: space.xxs },
  pressed: { backgroundColor: colors.raisedHigh },
  chevron: { ...type.heading, color: colors.textSecondary, transform: [{ rotate: '90deg' }] },
  chevronOpen: { transform: [{ rotate: '-90deg' }] },
  rowNotice: { paddingHorizontal: EDGE, marginTop: -space.xs, paddingBottom: space.sm },
  question: {
    gap: space.sm, paddingHorizontal: EDGE, paddingTop: space.md,
    borderTopWidth: stroke.hairline, borderTopColor: colors.hairline, backgroundColor: colors.ground,
  },
  answers: { flexDirection: 'row', gap: space.sm, marginTop: space.xs },
  answer: { flex: 1 },
});
