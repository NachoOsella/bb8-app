import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { powerStatus } from '../format';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, space } from '../theme';
import { useRecordingElapsed } from '../hooks/useRecordingElapsed';
import { StatusChip, type StatusVariant } from './StatusChip';

type Props = {
  /**
   * Reserved for the gamepad indicator (inventory G9), which the open gamepad pull request adds to
   * Drive: pass its chip here, e.g. `<StatusChip variant="ok" text="Gamepad" />`. It comes first, and
   * is the first to give up its word when the bar runs out of room. Nothing passes it today.
   */
  gamepad?: ReactNode;
};

/**
 * The top bar's status, on every screen: gamepad, recording clock, battery. Information only:
 * nothing here is a button. Each is a mark and a word, never color alone.
 */
export function StatusCluster({ gamepad }: Props) {
  return (
    <View style={styles.cluster}>
      {gamepad}
      <RecordingStatus />
      <BatteryStatus />
    </View>
  );
}

/** The red dot and the elapsed time while recording. */
function RecordingStatus() {
  const elapsed = useRecordingElapsed();
  return elapsed === null ? null : <StatusChip variant="recording" text={elapsed} accessibilityLabel={`Recording, ${elapsed}`} />;
}

/** A dot and Charging, OK, Low or Critical. The voltage lives in Diagnostics. */
function BatteryStatus() {
  const state = useRuntimeSnapshot(snapshot => snapshot.battery?.state ?? null);
  if (state === null) return null;
  const { label, color } = powerStatus({ state });
  const variant: StatusVariant = color === colors.success ? 'ok'
    : color === colors.warning ? 'warning' : color === colors.danger ? 'danger' : 'neutral';
  return <StatusChip variant={variant} text={label} accessibilityLabel={`Battery ${label}`} />;
}

const styles = StyleSheet.create({
  cluster: { flexDirection: 'row', alignItems: 'center', gap: space.md, flexShrink: 0 },
});
