import { AUTONOMY_NOTICE, type RuntimeSnapshot } from '../runtime';
import { errorMessage } from './format';
import type { Severity } from './theme';

/**
 * The global notice slot (doc 09): which one banner every screen shows, picked from the snapshot by
 * priority. Pure, so the slot itself only keeps what was dismissed. Toasts that only make sense
 * over the map (position corrected, tap replies) are not here: the Map shows them itself.
 */

/**
 * What the banner's one button does. `dismiss` only hides it; the others act. Each clear clears only
 * its own error, so one banner never erases another that has not been shown yet.
 */
export type NoticeAct = 'dismiss' | 'clearError' | 'clearSessionError' | 'reanchorHome' | 'disconnect';

/**
 * When a dismissed notice may show again. `never`: it is one event, and its id names it.
 * `afterCleared`: once its cause has gone and comes back. `nextConnection`: once per connection.
 */
export type NoticeReturns = 'never' | 'afterCleared' | 'nextConnection';

export type GlobalNotice = Readonly<{
  /** Same event or condition, same id: a dismissed id is not shown again (see `returns`). */
  id: string;
  severity: Severity;
  text: string;
  action: Readonly<{ label: string; act: NoticeAct; accessibilityLabel?: string }>;
  returns: NoticeReturns;
}>;

/** What each `autonomyNotice` text means, by the runtime's own values. */
export type AutonomyNoticeKind =
  | 'lifted' | 'reconnected' | 'stopped' | 'criticalBattery' | 'patrolTimeLimit' | 'arrived' | 'arrivedEstimated';

const STOPPED_TEXT: Readonly<Record<string, string>> = {
  [AUTONOMY_NOTICE.sensorTimeout]: 'BB-8 stopped driving itself: it stopped sending sensor data.',
  [AUTONOMY_NOTICE.brainTimeout]: 'BB-8 stopped driving itself: the phone fell behind.',
  [AUTONOMY_NOTICE.brainError]: 'BB-8 stopped driving itself: autonomy hit an error.',
  [AUTONOMY_NOTICE.goToFailed]: "Couldn't reach that spot.",
  [AUTONOMY_NOTICE.returnHomeFailed]: "Couldn't return home.",
  [AUTONOMY_NOTICE.relocalizeFailed]: "Couldn't find its place on the map.",
  [AUTONOMY_NOTICE.failed]: 'BB-8 stopped driving itself.',
};

export function autonomyNoticeKind(text: string): AutonomyNoticeKind {
  switch (text) {
    case AUTONOMY_NOTICE.lifted: return 'lifted';
    case AUTONOMY_NOTICE.reconnected: return 'reconnected';
    case AUTONOMY_NOTICE.criticalBattery: return 'criticalBattery';
    case AUTONOMY_NOTICE.patrolTimeLimit: return 'patrolTimeLimit';
    case AUTONOMY_NOTICE.arrivedWithEvidence: return 'arrived';
    case AUTONOMY_NOTICE.arrivedEstimated: return 'arrivedEstimated';
    // Any other text, known or new, is a reason BB-8 stopped: never hide it (ADR-031).
    default: return 'stopped';
  }
}

/** The id an autonomy notice has in the slot; the slot retires it when a new mode starts. */
export const autonomyNoticeId = (notice: Readonly<{ atMs: number }>) => `autonomy:${notice.atMs}`;

const DISMISS = { label: 'Dismiss', act: 'dismiss' } as const;
const AT_HOME = {
  label: "I'm at home", act: 'reanchorHome',
  accessibilityLabel: "I'm at home: BB-8 is on its starting spot, facing the same way",
} as const;

/** Every banner the snapshot calls for, highest priority first (doc 09, global notices). */
export function noticeCandidates(snapshot: RuntimeSnapshot): GlobalNotice[] {
  const { connection, autonomyNotice, mode, battery, lastLocalizationEvent: localization } = snapshot;
  const ready = connection.kind === 'ready';
  const manual = mode === 'manual';
  const autonomy = autonomyNotice && { id: autonomyNoticeId(autonomyNotice), kind: autonomyNoticeKind(autonomyNotice.text) };
  const notices: GlobalNotice[] = [];

  if (snapshot.reconnecting && !ready) {
    notices.push({
      id: 'reconnecting', severity: 'warning', text: 'Connection lost. Reconnecting to BB-8…',
      action: { label: 'Stop trying', act: 'disconnect', accessibilityLabel: 'Stop trying to reconnect' }, returns: 'never',
    });
  }
  if (snapshot.lifted) {
    const reconnected = autonomy?.kind === 'reconnected';
    notices.push({
      id: `lifted:${autonomyNotice?.atMs ?? 0}`,
      severity: 'danger',
      text: reconnected
        ? 'Reconnected. Put BB-8 on its home spot, facing the way it started.'
        : 'BB-8 was lifted. Put it on its home spot, facing the way it started.',
      action: AT_HOME,
      returns: 'never',
    });
  }
  // A new mode retires these: the slot dismisses them when one starts.
  if (autonomyNotice && autonomy && manual) {
    if (autonomy.kind === 'stopped') {
      notices.push({
        id: autonomy.id, severity: 'danger', text: STOPPED_TEXT[autonomyNotice.text] ?? autonomyNotice.text,
        action: DISMISS, returns: 'never',
      });
    } else if (autonomy.kind === 'criticalBattery') {
      notices.push({
        id: autonomy.id, severity: 'danger',
        text: 'Battery critical. BB-8 stopped driving itself. Charge it before the next run.',
        action: DISMISS, returns: 'never',
      });
    } else if (autonomy.kind === 'patrolTimeLimit') {
      notices.push({
        id: autonomy.id, severity: 'warning', text: 'Patrol ended after its time limit.', action: DISMISS, returns: 'never',
      });
    }
  }
  if (snapshot.lastError) {
    const text = errorMessage(snapshot.lastError);
    notices.push({
      id: `error:${text}`, severity: 'danger', text, action: { label: 'Dismiss', act: 'clearError' }, returns: 'never',
    });
  }
  // Its own clear: dismissing the error above must not erase this one unseen.
  if (snapshot.sessionError) {
    const text = `Recording problem: ${snapshot.sessionError}`;
    notices.push({
      id: `session:${text}`, severity: 'warning', text, action: { label: 'Dismiss', act: 'clearSessionError' }, returns: 'never',
    });
  }
  const reanchoredSince = (atMs: number) => snapshot.lastReanchorAtMs !== null && snapshot.lastReanchorAtMs >= atMs;
  if (ready && localization?.kind === 'Lost' && !reanchoredSince(localization.atMs)) {
    notices.push({
      id: `lost:${localization.atMs}`, severity: 'warning',
      text: "BB-8 isn't sure where it is. Bring it home and tap I'm at home.", action: DISMISS, returns: 'never',
    });
  }
  if (autonomy?.kind === 'arrivedEstimated' && manual) {
    notices.push({
      id: autonomy.id, severity: 'success', text: 'Arrived home, but the spot is estimated. Check BB-8 is on it.',
      action: { label: 'OK', act: 'dismiss' }, returns: 'never',
    });
  }
  // After a critical-battery stop the driver has been told already.
  if (ready && battery?.state === POWER_CRITICAL && manual && autonomy?.kind !== 'criticalBattery') {
    notices.push({
      id: 'battery-critical', severity: 'danger', text: "Battery critical. BB-8 won't drive itself until it's charged.",
      action: DISMISS, returns: 'afterCleared',
    });
  }
  if (ready && battery?.state === POWER_LOW) {
    notices.push({
      id: 'battery-low', severity: 'warning', text: 'Battery low. Charge BB-8 soon.', action: DISMISS, returns: 'nextConnection',
    });
  }
  return notices;
}

/** The one banner to show: the first candidate whose id is not dismissed (a Set or a Map of ids). */
export function pickNotice(snapshot: RuntimeSnapshot, dismissed: { has: (id: string) => boolean }): GlobalNotice | null {
  return noticeCandidates(snapshot).find(({ id }) => !dismissed.has(id)) ?? null;
}

// Power state codes: doc 04 §4.1.
const POWER_LOW = 3;
const POWER_CRITICAL = 4;
