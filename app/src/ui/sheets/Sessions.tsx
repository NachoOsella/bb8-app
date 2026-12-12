import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { aggregateHistoricalStats, type SessionStats, type SessionSummary } from '../../runtime';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { ListRow } from '../components/ListRow';
import { SectionHeading } from '../components/SectionHeading';
import { Segmented } from '../components/Segmented';
import { StageActions } from '../components/StageActions';
import { Body, Caption, Heading, Label, Reading, Small } from '../components/Type';
import { distance, duration, fileSize, modeWord, moment, plural, powerStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, EDGE, maxFontSize, space, stroke, type } from '../theme';
import { useProvideInnerBack } from './innerBack';

type Tab = 'history' | 'sessions';
type History = ReturnType<typeof aggregateHistoricalStats>;

/** Nothing under the title: the Menu row and the Sessions tab already give the count. */
export function SessionsSubtitle() {
  return null;
}

const speed = (mps: number) => `${mps.toFixed(2)} m/s`;

/**
 * Stats (ia.md §6.12): History opens on a few large readings, then calm all-time figures and the
 * recent drives; Sessions lists the recordings, and one opens in place with Back to the list.
 */
export function SessionsBody() {
  const runtime = useRuntime();
  const sessions = useRuntimeSnapshot(snapshot => snapshot.sessions);
  const liveStats = useRuntimeSnapshot(snapshot => snapshot.liveStats);
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState<Tab>('history');
  const [selectedName, setSelectedName] = useState<string | null>(null);

  useEffect(() => {
    void runtime.refreshSessions().finally(() => setLoaded(true));
  }, [runtime]);

  const history = useMemo(() => aggregateHistoricalStats(sessions), [sessions]);
  const selected = selectedName ? sessions.find(session => session.name === selectedName) ?? null : null;
  useProvideInnerBack(selected !== null, 'Sessions', () => setSelectedName(null));

  if (selected) return <SessionDetail key={selected.name} session={selected} onDeleted={() => setSelectedName(null)} />;

  const open = (name: string) => {
    setTab('sessions');
    setSelectedName(name);
  };

  return (
    <View style={styles.root}>
      <View style={styles.tabs}>
        <Segmented
          accessibilityLabel="Stats"
          options={[
            { value: 'history', label: 'History' },
            { value: 'sessions', label: sessions.length ? `Sessions (${sessions.length})` : 'Sessions' },
          ]}
          value={tab}
          onChange={setTab}
        />
      </View>
      <ScrollView overScrollMode="never" contentContainerStyle={styles.scroll}>
        {tab === 'history'
          ? <HistoryView liveStats={liveStats} history={history} sessions={sessions} loaded={loaded} onOpen={open} />
          : <SessionList sessions={sessions} loaded={loaded} onOpen={open} />}
      </ScrollView>
    </View>
  );
}

type HistoryProps = {
  liveStats: SessionStats | null;
  history: History;
  sessions: readonly SessionSummary[];
  loaded: boolean;
  onOpen: (name: string) => void;
};

function HistoryView({ liveStats, history, sessions, loaded, onOpen }: HistoryProps) {
  return (
    <>
      {liveStats && <ThisConnection stats={liveStats} />}
      {sessions.length === 0
        ? loaded ? (liveStats ? <Small style={styles.footnote}>{EMPTY_BODY}</Small> : <Empty />) : <Loading />
        : (
          <>
            <SectionHeading first={!liveStats}>All time</SectionHeading>
            <View style={styles.figures}>
              <Figure label="Distance" value={distance(history.totalDistanceM)} />
              <Figure label="Time recorded" value={duration(history.totalDurationMs)} />
              <Figure label="Top speed" value={speed(history.topSpeedMps)} />
              <Figure label="Average speed" value={speed(history.avgSpeedMps)} />
              <Figure label="Longest drive" value={duration(history.longestDurationMs)} />
              <Figure label="Farthest drive" value={distance(history.farthestDistanceM)} />
              <Figure label="Bumps" value={history.totalCollisions.toLocaleString()} />
              <Figure label="Marks" value={history.totalMarks.toLocaleString()} />
            </View>
            <RecentDrives sessions={sessions} onOpen={onOpen} />
            <Small style={styles.footnote}>
              {plural(history.sessionCount, 'recording')}, {fileSize(history.totalBytes)} on this phone.
            </Small>
          </>
        )}
    </>
  );
}

/** Three large readings for the connection under way, and the rest in one quiet sentence. */
function ThisConnection({ stats }: { stats: SessionStats }) {
  return (
    <>
      <SectionHeading first>This connection</SectionHeading>
      <View style={styles.heroes}>
        <Hero label="Distance" value={distance(stats.distanceM)} />
        <Hero label="Driving" value={duration(stats.activeDriveMs)} />
        <Hero label="Connected" value={duration(stats.durationMs)} />
      </View>
      <Small style={styles.after}>Top speed {speed(stats.maxSpeedMps)}. {bumpsAndMarks(stats.collisions, stats.marks)}</Small>
    </>
  );
}

function bumpsAndMarks(bumps: number, marks: number): string {
  if (bumps === 0 && marks === 0) return 'No bumps or marks yet.';
  if (marks === 0) return `${plural(bumps, 'bump')}.`;
  if (bumps === 0) return `${plural(marks, 'mark')}.`;
  return `${plural(bumps, 'bump')} and ${plural(marks, 'mark')}.`;
}

/** The last eight recordings by distance; each bar opens its recording. */
function RecentDrives({ sessions, onOpen }: { sessions: readonly SessionSummary[]; onOpen: (name: string) => void }) {
  const recent = useMemo(() => sessions.filter(session => session.stats !== null).slice(0, 8).reverse(), [sessions]);
  const longest = Math.max(0.1, ...recent.map(session => session.stats?.distanceM ?? 0));
  if (recent.length === 0) return null;
  return (
    <>
      <SectionHeading>Recent drives</SectionHeading>
      <Small style={styles.lead}>Meters per recording, oldest first. Tap a bar to open it.</Small>
      <View style={styles.chart}>
        {recent.map(session => {
          const meters = session.stats?.distanceM ?? 0;
          const day = session.startedAtMs ? shortDay(session.startedAtMs) : '';
          return (
            <Pressable
              key={session.name}
              accessibilityRole="button"
              accessibilityLabel={`Recording ${session.startedAtMs ? moment(session.startedAtMs) : session.name}, ${distance(meters)}`}
              onPress={() => onOpen(session.name)}
              style={styles.barColumn}
            >
              {({ pressed }) => (
                <>
                  <Caption maxFontSizeMultiplier={1} numberOfLines={1}>{meters.toFixed(0)}</Caption>
                  <View style={styles.barSpace}>
                    <View style={[styles.bar, pressed && styles.barPressed, { height: `${Math.max(3, Math.round(100 * meters / longest))}%` }]} />
                  </View>
                  <Caption maxFontSizeMultiplier={1} numberOfLines={1} style={styles.day}>{day}</Caption>
                </>
              )}
            </Pressable>
          );
        })}
      </View>
    </>
  );
}

function SessionList({ sessions, loaded, onOpen }: { sessions: readonly SessionSummary[]; loaded: boolean; onOpen: (name: string) => void }) {
  if (sessions.length === 0) return loaded ? <Empty /> : <Loading />;
  const lined = sessions.length > 5;
  return (
    <View style={styles.list}>
      {sessions.map((session, index) => (
        <View key={session.name}>
          {lined && index > 0 && <View style={styles.hairline} />}
          <ListRow
            title={sessionTitle(session)}
            meta={summary(session)}
            onPress={() => onOpen(session.name)}
            accessibilityLabel={`Open ${sessionTitle(session)}, ${summary(session)}`}
          />
        </View>
      ))}
    </View>
  );
}

const sessionTitle = ({ label, startedAtMs, name }: SessionSummary) =>
  label ?? (startedAtMs === null ? name : moment(startedAtMs));

/** Duration, distance, bumps, marks: the facts that tell recordings apart. Zeros are left out. */
function summary({ durationMs, bytes, stats }: SessionSummary): string {
  const parts = [durationMs === null ? 'Cut short' : duration(durationMs)];
  if (!stats) return [...parts, fileSize(bytes)].join(', ');
  parts.push(distance(stats.distanceM));
  if (stats.collisions > 0) parts.push(plural(stats.collisions, 'bump'));
  if (stats.marks > 0) parts.push(plural(stats.marks, 'mark'));
  return parts.join(', ');
}

/** One recording: three readings, the rest as quiet rows, file details folded. Share and Delete stay below. */
function SessionDetail({ session, onDeleted }: { session: SessionSummary; onDeleted: () => void }) {
  const runtime = useRuntime();
  const [deleting, setDeleting] = useState(false);
  const [details, setDetails] = useState(false);
  const { name, label, startedAtMs, durationMs, eventCount, bytes, stats } = session;
  const title = sessionTitle(session);
  const endPower = stats?.batteryEndState != null ? powerStatus({ state: stats.batteryEndState }).label : null;
  const marks = stats ? Object.entries(stats.markCounts).map(([mark, count]) => `${mark} ${count}`).join(', ') : '';

  return (
    <View style={styles.root}>
      <ScrollView overScrollMode="never" contentContainerStyle={styles.scroll}>
        <View style={styles.detailTitle}>
          <Heading numberOfLines={2}>{title}</Heading>
          {label && startedAtMs !== null && <Small>{moment(startedAtMs)}</Small>}
        </View>
        <View style={styles.heroes}>
          <Hero label="Distance" value={stats ? distance(stats.distanceM) : '–'} />
          <Hero label="Duration" value={durationMs === null ? 'Cut short' : duration(durationMs)} />
          <Hero label="Top speed" value={stats ? speed(stats.maxSpeedMps) : '–'} />
        </View>
        {stats && (
          <View style={styles.facts}>
            <Fact name="Active drive" value={duration(stats.activeDriveMs)} />
            <Fact
              name="Area covered"
              value={stats.areaWidthM > 0 || stats.areaHeightM > 0 ? `${stats.areaWidthM.toFixed(1)} × ${stats.areaHeightM.toFixed(1)} m` : '–'}
            />
            <Fact name="Average speed" value={speed(stats.avgSpeedMps)} />
            <Fact name="Bumps" value={String(stats.collisions)} />
            <Fact name="Marks" value={String(stats.marks)} detail={marks || undefined} />
            {stats.modes.length > 0 && <Fact name="Modes" value={[...new Set(stats.modes.map(modeWord))].join(', ')} />}
            {stats.batteryStartV !== null && <Fact name="Battery at the start" value={`${stats.batteryStartV.toFixed(2)} V`} />}
            {endPower && <Fact name="Battery at the end" value={endPower} />}
          </View>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Recording details"
          accessibilityState={{ expanded: details }}
          onPress={() => setDetails(!details)}
          style={({ pressed }) => [styles.fold, pressed && styles.pressed]}
        >
          <Body color={colors.textPrimary} style={styles.flex}>Recording details</Body>
          <Text maxFontSizeMultiplier={maxFontSize.body} style={[styles.chevron, details && styles.chevronOpen]}>{'›'}</Text>
        </Pressable>
        {details && (
          <View style={styles.facts}>
            {stats && <Fact name="Telemetry" value={`${plural(stats.sampleCount, 'sample')}, ${plural(stats.rxGapCount, 'BLE gap')}`} />}
            {eventCount !== null && <Fact name="Events" value={eventCount.toLocaleString()} />}
            <Fact name="Size" value={fileSize(bytes)} />
            <Text maxFontSizeMultiplier={maxFontSize.caption} numberOfLines={1} ellipsizeMode="middle" style={styles.file}>{name}</Text>
          </View>
        )}
      </ScrollView>

      {deleting ? (
        <View accessibilityLiveRegion="polite" style={styles.question}>
          <Heading>Delete this recording?</Heading>
          <Body>{title} is removed from this phone.</Body>
          <View style={styles.answers}>
            <Button label="Keep" onPress={() => setDeleting(false)} style={styles.flex} />
            <Button
              variant="danger"
              label="Delete"
              accessibilityLabel={`Delete ${title}`}
              onPress={() => {
                void runtime.deleteSession(name);
                onDeleted();
              }}
              style={styles.flex}
            />
          </View>
        </View>
      ) : (
        <StageActions>
          <Button variant="primary" label="Share" accessibilityLabel={`Share ${title}`} onPress={() => void runtime.shareSession(name)} style={styles.flex} />
          <Button variant="quiet" color={colors.danger} label="Delete…" accessibilityLabel={`Delete ${title}`} onPress={() => setDeleting(true)} />
        </StageActions>
      )}
    </View>
  );
}

/** "34.1 m" as a large 34.1 and a small m (visual-system §10.9). */
function withUnit(text: string): [string, string | null] {
  const match = /^(.*\d)\s([a-zA-Z/]+)$/.exec(text);
  return match ? [match[1] ?? text, match[2] ?? null] : [text, null];
}

function Hero({ label, value }: { label: string; value: string }) {
  const [figure, unit] = withUnit(value);
  return (
    <View accessible accessibilityLabel={`${label} ${value}`} style={styles.hero}>
      <Reading>
        {figure}
        {unit && <Text style={styles.unitSmall}>{` ${unit}`}</Text>}
      </Reading>
      <Label>{label}</Label>
    </View>
  );
}

/** One of the all-time figures: the value, its name under it, no box. */
function Figure({ label, value }: { label: string; value: string }) {
  return (
    <View accessible accessibilityLabel={`${label} ${value}`} style={styles.figure}>
      <Text maxFontSizeMultiplier={maxFontSize.reading} numberOfLines={1} style={styles.figureValue}>
        {withUnit(value)[0]}
        {withUnit(value)[1] && <Text style={styles.unitSmall}>{` ${withUnit(value)[1]}`}</Text>}
      </Text>
      <Label>{label}</Label>
    </View>
  );
}

function Fact({ name, value, detail }: { name: string; value: string; detail?: string }) {
  return (
    <View accessible accessibilityLabel={`${name} ${value}${detail ? `, ${detail}` : ''}`} style={styles.fact}>
      <View style={styles.factLine}>
        <Body style={styles.factName}>{name}</Body>
        <Body color={colors.textPrimary} style={styles.factValue}>{value}</Body>
      </View>
      {detail && <Small style={styles.factDetail}>{detail}</Small>}
    </View>
  );
}

const EMPTY_BODY = 'Tap Record on the Drive screen and drive. Each recording adds to your history.';

function Empty() {
  return <EmptyState title="No recordings yet" body={EMPTY_BODY} />;
}

function Loading() {
  return <Small style={styles.footnote}>Loading recordings…</Small>;
}

/** "Dec 6", as Rooms and Sessions write days: "6/12" reads as June 12 in an English UI. */
function shortDay(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  tabs: { paddingHorizontal: EDGE, paddingTop: space.sm },
  scroll: { flexGrow: 1, paddingBottom: space.lg },
  heroes: { flexDirection: 'row', gap: space.md, paddingHorizontal: EDGE },
  hero: { flex: 1, gap: space.xs },
  unitSmall: { ...type.caption, fontSize: 13, color: colors.textSecondary },
  after: { paddingHorizontal: EDGE, marginTop: space.sm },
  figures: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: EDGE, rowGap: space.md, columnGap: space.md },
  figure: { width: '46%', flexGrow: 1, gap: space.xxs },
  figureValue: { ...type.title, color: colors.cream, fontVariant: ['tabular-nums'] },
  lead: { paddingHorizontal: EDGE, marginBottom: space.sm },
  chart: { flexDirection: 'row', height: 148, marginHorizontal: EDGE },
  barColumn: { flex: 1, alignItems: 'center', gap: space.xs },
  // Each column draws its piece of the baseline, so the line runs under the bars, above the days.
  barSpace: {
    flex: 1, width: '100%', justifyContent: 'flex-end', alignItems: 'center',
    borderBottomWidth: stroke.hairline, borderBottomColor: colors.stroke,
  },
  day: { marginBottom: space.xs },
  bar: { width: '70%', maxWidth: 20, backgroundColor: colors.cream },
  barPressed: { backgroundColor: colors.creamPressed },
  footnote: { paddingHorizontal: EDGE, marginTop: space.lg },
  list: { paddingTop: space.sm },
  hairline: { height: stroke.hairline, backgroundColor: colors.hairline, marginLeft: EDGE },
  detailTitle: { paddingHorizontal: EDGE, paddingTop: space.md, paddingBottom: space.md, gap: space.xxs },
  facts: { paddingHorizontal: EDGE, marginTop: space.lg },
  fact: { paddingVertical: space.xs },
  factLine: { flexDirection: 'row', gap: space.md, alignItems: 'baseline' },
  factName: { flex: 1 },
  factValue: { flexShrink: 1, textAlign: 'right' },
  factDetail: { textAlign: 'right' },
  fold: {
    flexDirection: 'row', alignItems: 'center', minHeight: control.rowHeight, paddingHorizontal: EDGE, marginTop: space.md,
  },
  pressed: { backgroundColor: colors.raisedHigh },
  chevron: { ...type.heading, color: colors.textSecondary, transform: [{ rotate: '90deg' }] },
  chevronOpen: { transform: [{ rotate: '-90deg' }] },
  file: { ...type.caption, color: colors.textSecondary, marginTop: space.sm },
  question: {
    gap: space.sm, paddingHorizontal: EDGE, paddingTop: space.md,
    borderTopWidth: stroke.hairline, borderTopColor: colors.hairline,
  },
  answers: { flexDirection: 'row', gap: space.sm, marginTop: space.xs },
});
