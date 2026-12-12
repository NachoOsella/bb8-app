import { useCallback, useRef, useState } from 'react';
import { StyleSheet, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import { AimDial } from '../components/AimDial';
import { AimPanel } from '../components/AimPanel';
import { Button } from '../components/Button';
import { DriveReadout, READOUT_HEIGHT, type ReadoutFit } from '../components/DriveReadout';
import { Faceplate } from '../components/Faceplate';
import type { DragHandle } from '../components/fingerTracker';
import { Joystick } from '../components/Joystick';
import { MARK_CAPTION_HEIGHT, MARK_KEYS_HEIGHT, MarkRow } from '../components/MarkRow';
import { Notice } from '../components/Notice';
import { Segmented } from '../components/Segmented';
import { TASK_CARD_HEIGHT, TASK_CARD_MIN_HEIGHT, TaskCard } from '../components/TaskCard';
import { StatusChip } from '../components/StatusChip';
import { MenuButton, TopBar } from '../components/TopBar';
import { TOP_SPEEDS } from '../format';
import { useGamepad } from '../hooks/useGamepad';
import { usePhoneHeading } from '../hooks/usePhoneHeading';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { SheetBody, SheetHeader, type SheetName } from '../sheets/Sheet';
import { EDGE, grid, space } from '../theme';

type Props = {
  sheet: SheetName | null;
  onOpen: (sheet: SheetName) => void;
  /** Up one level from the open sheet. */
  onBack: () => void;
  onClose: () => void;
};

/**
 * Mounted only while the robot is ready; unmounting stops it. Re-rendering it re-renders the
 * joystick, so select only what rarely changes here: the stage, the action row and the top bar are
 * leaves of their own. A sheet opens over the top bar and the stage; the dial only shrinks, so BB-8
 * keeps going.
 */
export function DriveScreen({ sheet, onOpen, onBack, onClose }: Props) {
  const runtime = useRuntime();
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  const unaimed = useRuntimeSnapshot(({ steering, aligned, mode, aiming: busy }) =>
    steering === 'room' && !aligned && mode === 'manual' && !busy);
  const well = useRef<DragHandle>(null);
  usePhoneHeading();
  // A paired Bluetooth gamepad drives too (ADR-048), under sheets as well; its name shows in the top bar.
  const pad = useGamepad();

  const drive = useCallback((x: number, y: number) => runtime.setJoystick(x, y), [runtime]);
  const release = useCallback(() => void runtime.releaseJoystick(), [runtime]);
  const turn = useCallback((degrees: number) => runtime.setAimHeading(degrees), [runtime]);
  const openMap = useCallback(() => onOpen('map'), [onOpen]);

  const stop = useCallback(() => {
    void runtime.emergencyStop();
    // Without this, a finger still on the well would move BB-8 again: the joystick at its next
    // heartbeat, the aim dial at its next move.
    well.current?.cancel();
  }, [runtime]);

  return (
    <Faceplate
      topBar={sheet ? <SheetHeader sheet={sheet} onBack={onBack} onClose={onClose} /> : <DriveTopBar pad={pad} onOpen={onOpen} />}
      hint={!sheet && unaimed ? <Notice severity="info" text="Up is the way BB-8 first faced. Aim it so up is away from you." /> : undefined}
      actions={sheet ? undefined : aiming ? <AimActions /> : <DriveActions unaimed={unaimed} onMap={openMap} />}
      deck={{
        dial: sheet ? 'compact' : 'full',
        onStop: stop,
        main: size => (
          aiming
            ? <AimDial ref={well} size={size} onHeading={turn} />
            : <Joystick ref={well} size={size} onVector={drive} onRelease={release} />
        ),
      }}
    >
      {sheet ? <SheetBody sheet={sheet} onOpen={onOpen} onClose={onClose} /> : <DriveStage />}
    </Faceplate>
  );
}

/** The top speed control's height without its name, and the name's line, in dp at font scale 1. */
const SPEED_HEIGHT = 48;
const SPEED_NAME_HEIGHT = 22;

type StageFit = { pad: number; gap: number; speedName: boolean; markCaption: boolean };

/** From roomy to tight: each step gives up a little more for the readings or the task card. */
const FITS: readonly StageFit[] = [
  { pad: space.lg, gap: space.lg, speedName: true, markCaption: true },
  // Spacing gives way before a name does, so "Top speed" does not come and go with Record.
  { pad: space.md, gap: space.md, speedName: true, markCaption: true },
  { pad: space.lg, gap: space.lg, speedName: false, markCaption: true },
  { pad: space.md, gap: space.md, speedName: false, markCaption: true },
  { pad: space.md, gap: space.md, speedName: false, markCaption: false },
  { pad: space.sm, gap: space.md, speedName: false, markCaption: false },
  { pad: space.sm, gap: space.sm, speedName: false, markCaption: false },
];

/** The first fit that leaves the top slot `wanted`, else the first that leaves it `needed`, else the tightest. */
function fitStage(stage: number, recording: boolean, wanted: number, needed: number) {
  const top = ({ pad, gap, speedName, markCaption }: StageFit) => stage - pad - gap - SPEED_HEIGHT -
    (speedName ? SPEED_NAME_HEIGHT : 0) - (recording ? MARK_KEYS_HEIGHT + (markCaption ? MARK_CAPTION_HEIGHT : 0) + gap : 0);
  const fit = FITS.find(each => top(each) >= wanted) ?? FITS.find(each => top(each) >= needed) ?? FITS[FITS.length - 1]!;
  return { ...fit, top: top(fit) };
}

/**
 * The stage, in fixed slots so nothing shifts when something appears: readings (or the task card
 * while BB-8 drives itself) at the top, then the recording marks and the top speed, both close to
 * the thumbs. When room runs short (a banner, a short phone) the spacing, then the "Top speed" name
 * and the marks' line give way first, so the readings or the card keep their place.
 */
function DriveStage() {
  const runtime = useRuntime();
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  const recording = useRuntimeSnapshot(snapshot => snapshot.recording);
  const maxSpeed = useRuntimeSnapshot(snapshot => snapshot.maxSpeed);
  const [stage, onStage] = useHeight();

  if (aiming) {
    return <View onLayout={onStage} style={[styles.stage, { paddingTop: space.lg }]}><AimPanel room={stage} /></View>;
  }

  const manual = mode === 'manual';
  const fit = fitStage(
    stage, recording,
    manual ? READOUT_HEIGHT.full : TASK_CARD_HEIGHT,
    manual ? READOUT_HEIGHT.values : TASK_CARD_MIN_HEIGHT,
  );

  return (
    <View onLayout={onStage} style={[styles.stage, { paddingTop: fit.pad, gap: fit.gap }]}>
      <View style={styles.top}>
        {manual ? <DriveReadout fit={readoutFit(fit.top)} /> : <TaskCard mode={mode} room={fit.top} />}
      </View>
      <View style={{ gap: fit.gap }}>
        {recording && <MarkRow caption={fit.markCaption} />}
        <Segmented
          label={fit.speedName ? 'Top speed' : undefined}
          accessibilityLabel="Top speed"
          options={TOP_SPEEDS}
          value={maxSpeed}
          onChange={speed => runtime.setMaxSpeed(speed)}
        />
      </View>
    </View>
  );
}

const readoutFit = (room: number): ReadoutFit =>
  room >= READOUT_HEIGHT.full ? 'full' : room >= READOUT_HEIGHT.values ? 'values' : 'none';

/** A view's height, from its last layout. */
function useHeight(): [number, (event: LayoutChangeEvent) => void] {
  const [height, setHeight] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => setHeight(Math.floor(event.nativeEvent.layout.height)), []);
  return [height, onLayout];
}

/** Map, Aim (outlined until BB-8 is aimed) and Record, which reads Stop recording while it runs. */
function DriveActions({ unaimed, onMap }: { unaimed: boolean; onMap: () => void }) {
  const runtime = useRuntime();
  const recording = useRuntimeSnapshot(snapshot => snapshot.recording);
  // Shares of 1, 1 and 2, fixed so no key moves when Record turns into "Stop recording" (about
  // 150 dp): 76, 76 and 152 on a 360 dp phone.
  const unit = (Math.min(useWindowDimensions().width, grid.maxWidth) - 2 * EDGE - 2 * space.sm) / 4;
  const short = { width: unit };
  return (
    <>
      <Button label="Map" accessibilityLabel="Open the map" onPress={onMap} style={short} />
      <Button
        label="Aim"
        accessibilityLabel="Aim BB-8"
        accessibilityHint={unaimed ? 'Up on the dial is still the way BB-8 first faced.' : undefined}
        suggested={unaimed}
        onPress={() => void runtime.beginAim()}
        style={short}
      />
      <Button
        label={recording ? 'Stop recording' : 'Record'}
        accessibilityLabel={recording ? 'Stop recording' : 'Start recording'}
        selected={recording}
        onPress={() => (recording ? void runtime.stopRecording() : runtime.startRecording())}
        style={{ width: 2 * unit }}
      />
    </>
  );
}

function AimActions() {
  const runtime = useRuntime();
  return (
    <>
      <Button label="Cancel" accessibilityLabel="Cancel aiming" onPress={() => void runtime.cancelAim()} style={styles.half} />
      <Button variant="primary" label="Set forward" onPress={() => void runtime.confirmAim()} style={styles.half} />
    </>
  );
}

function DriveTopBar({ pad, onOpen }: { pad: string | null; onOpen: (sheet: SheetName) => void }) {
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  // Cancel and Set forward are in the action row; nothing may open over the aim dial meanwhile.
  const aiming = useRuntimeSnapshot(snapshot => snapshot.aiming);
  return (
    <TopBar
      title={aiming ? 'Aim BB-8' : device?.name ?? 'BB-8'}
      size={aiming ? 'title' : 'heading'}
      trailing={aiming ? undefined : <MenuButton onPress={() => onOpen('setup')} />}
      gamepad={pad ? <StatusChip variant="ok" text="Gamepad" accessibilityLabel={`Gamepad connected: ${pad}`} /> : undefined}
    />
  );
}

const styles = StyleSheet.create({
  stage: { flex: 1, paddingHorizontal: EDGE },
  top: { flex: 1, minHeight: 0, overflow: 'hidden' },
  half: { flex: 1 },
});
