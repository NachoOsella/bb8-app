import { useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { aggregateHistoricalStats, type SessionStats, type SessionSummary } from '../../runtime';
import { Key } from '../components/Key';
import { Rail } from '../components/Rail';
import { Body, Label, Reading } from '../components/Type';
import { distance, duration, fileSize, moment, plural, powerStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';

type Tab = 'history' | 'sessions';

export function SessionsSubtitle() {
  const sessions = useRuntimeSnapshot(snapshot => snapshot.sessions);
  const totalDistance = useMemo(
    () => sessions.reduce((sum, session) => sum + (session.stats?.distanceM ?? 0), 0),
    [sessions],
  );
  return (
    <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.detail}>
      {sessions.length
        ? `${plural(sessions.length, 'session')} · ${distance(totalDistance)}`
        : 'Live & saved stats'}
    </Text>
  );
}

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

  if (selected) {
    return (
      <SessionDetail
        session={selected}
        onBack={() => setSelectedName(null)}
        onDeleted={() => setSelectedName(null)}
      />
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.tabsWrap}>
        <View accessibilityRole="tablist" style={styles.tabs}>
          <TabButton label="History" selected={tab === 'history'} onPress={() => setTab('history')} />
          <TabButton
            label={sessions.length ? `Sessions (${sessions.length})` : 'Sessions'}
            selected={tab === 'sessions'}
            onPress={() => setTab('sessions')}
          />
        </View>
      </View>

      <ScrollView overScrollMode="never" contentContainerStyle={styles.scroll}>
        {tab === 'history' ? (
          <HistoryView
            liveStats={liveStats}
            history={history}
            sessions={sessions}
            loaded={loaded}
            onSelectSession={name => {
              setTab('sessions');
              setSelectedName(name);
            }}
          />
        ) : sessions.length === 0 ? (
          loaded ? <Empty /> : null
        ) : (
          sessions.map((session, index) => (
            <View key={session.name}>
              {index > 0 && <View style={styles.rail}><Rail /></View>}
              <SessionRow session={session} onSelect={() => setSelectedName(session.name)} />
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

function TabButton({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.tab, selected && styles.tabSelected, !selected && pressed && styles.tabPressed]}
    >
      <Text maxFontSizeMultiplier={1.1} style={[styles.tabLabel, selected && styles.tabLabelSelected]}>{label}</Text>
    </Pressable>
  );
}

function HistoryView({
  liveStats,
  history,
  sessions,
  loaded,
  onSelectSession,
}: {
  liveStats: SessionStats | null;
  history: ReturnType<typeof aggregateHistoricalStats>;
  sessions: readonly SessionSummary[];
  loaded: boolean;
  onSelectSession: (name: string) => void;
}) {
  const recent = useMemo(
    () => sessions.filter(session => session.stats !== null).slice(0, 8).reverse(),
    [sessions],
  );
  const maxRecentDistance = useMemo(
    () => Math.max(0.1, ...recent.map(session => session.stats?.distanceM ?? 0)),
    [recent],
  );

  return (
    <View style={styles.history}>
      {liveStats && (
        <>
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Label color={colors.cyan}>Current connection</Label>
              <Label>{duration(liveStats.durationMs)}</Label>
            </View>
            <View style={styles.grid}>
              <StatTile label="Distance" value={distance(liveStats.distanceM)} />
              <StatTile label="Top speed" value={`${liveStats.maxSpeedMps.toFixed(2)} m/s`} />
              <StatTile label="Active drive" value={duration(liveStats.activeDriveMs)} />
              <StatTile label="Bumps / marks" value={`${liveStats.collisions} / ${liveStats.marks}`} />
            </View>
          </View>
          <View style={styles.rail}><Rail /></View>
        </>
      )}

      {sessions.length === 0 ? (
        loaded ? <Empty /> : null
      ) : (
        <>
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Label>All-time history</Label>
              <Label>{fileSize(history.totalBytes)}</Label>
            </View>
            <View style={styles.grid}>
              <StatTile label="Total distance" value={distance(history.totalDistanceM)} />
              <StatTile label="Total time" value={duration(history.totalDurationMs)} />
              <StatTile label="Top speed" value={`${history.topSpeedMps.toFixed(2)} m/s`} />
              <StatTile label="Avg speed" value={`${history.avgSpeedMps.toFixed(2)} m/s`} />
              <StatTile label="Sessions" value={String(history.sessionCount)} />
              <StatTile label="Bumps / marks" value={`${history.totalCollisions} / ${history.totalMarks}`} />
            </View>
            <View style={styles.records}>
              <Text style={styles.detail}>
                Longest <Text style={styles.highlight}>{duration(history.longestDurationMs)}</Text>
                {'  ·  '}
                Farthest <Text style={styles.highlight}>{distance(history.farthestDistanceM)}</Text>
              </Text>
            </View>
          </View>

          {recent.length > 0 && (
            <>
              <View style={styles.rail}><Rail /></View>
              <View style={styles.section}>
                <View style={styles.sectionHead}>
                  <Label>Recent drives (distance)</Label>
                  <Label>Tap bar for detail</Label>
                </View>
                <View style={styles.bars}>
                  {recent.map(session => {
                    const dist = session.stats?.distanceM ?? 0;
                    const share = Math.max(0.08, dist / maxRecentDistance);
                    const tag = session.startedAtMs ? shortDay(session.startedAtMs) : '';
                    return (
                      <Pressable
                        key={session.name}
                        accessibilityRole="button"
                        accessibilityLabel={`Session ${tag}, ${distance(dist)}`}
                        onPress={() => onSelectSession(session.name)}
                        style={({ pressed }) => [styles.barCol, pressed && styles.dimmed]}
                      >
                        <Text maxFontSizeMultiplier={1} style={styles.barValue}>{dist.toFixed(0)}m</Text>
                        <View style={styles.barTrack}>
                          <View style={[styles.barFill, { height: `${Math.round(share * 100)}%` }]} />
                        </View>
                        <Text maxFontSizeMultiplier={1} numberOfLines={1} style={styles.barDay}>{tag}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </>
          )}
        </>
      )}
    </View>
  );
}

function SessionRow({ session, onSelect }: { session: SessionSummary; onSelect: () => void }) {
  const { name, label, startedAtMs, durationMs, bytes, stats } = session;
  const started = startedAtMs === null ? null : moment(startedAtMs);
  const title = label ?? started ?? name;
  const summaryParts = [
    durationMs === null ? 'Cut short' : duration(durationMs),
    stats ? distance(stats.distanceM) : null,
    stats && stats.maxSpeedMps > 0 ? `${stats.maxSpeedMps.toFixed(2)} m/s` : null,
    stats && (stats.collisions > 0 || stats.marks > 0)
      ? `${stats.collisions} bumps · ${stats.marks} marks`
      : fileSize(bytes),
  ].filter((part): part is string => part !== null);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Inspect ${title}`}
      onPress={onSelect}
      style={({ pressed }) => [styles.sessionRow, pressed && styles.rowPressed]}
    >
      <View style={styles.sessionMain}>
        <Text maxFontSizeMultiplier={1.25} numberOfLines={1} style={styles.title}>{title}</Text>
        <Text maxFontSizeMultiplier={1.2} numberOfLines={1} style={styles.detail}>{summaryParts.join(' · ')}</Text>
      </View>
      <Label color={colors.cream}>Stats</Label>
    </Pressable>
  );
}

function SessionDetail({
  session,
  onBack,
  onDeleted,
}: {
  session: SessionSummary;
  onBack: () => void;
  onDeleted: () => void;
}) {
  const runtime = useRuntime();
  const { name, label, startedAtMs, durationMs, eventCount, bytes, stats } = session;
  const started = startedAtMs === null ? null : moment(startedAtMs);
  const title = label ?? started ?? name;
  const endPower = stats?.batteryEndState !== null && stats?.batteryEndState !== undefined
    ? powerStatus({ state: stats.batteryEndState })
    : null;
  const markEntries = stats ? Object.entries(stats.markCounts) : [];

  const confirmDelete = () => {
    Alert.alert('Delete this recording?', `${title} will be removed from this phone.`, [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          void runtime.deleteSession(name);
          onDeleted();
        },
      },
    ], { cancelable: true });
  };

  return (
    <ScrollView overScrollMode="never" contentContainerStyle={styles.detailScroll}>
      <View style={styles.detailTop}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to all sessions"
          onPress={onBack}
          style={({ pressed }) => [styles.backBtn, pressed && styles.dimmed]}
        >
          <Label color={colors.cream}>← All sessions</Label>
        </Pressable>
        <Text maxFontSizeMultiplier={1.25} style={styles.detailTitle}>{title}</Text>
        {label && started && <Text style={styles.detail}>{started}</Text>}
      </View>

      <View style={styles.rail}><Rail /></View>

      <View style={styles.section}>
        <View style={styles.grid}>
          <StatTile label="Duration" value={durationMs === null ? 'Cut short' : duration(durationMs)} />
          <StatTile label="Active drive" value={stats ? duration(stats.activeDriveMs) : '–'} />
          <StatTile label="Distance" value={stats ? distance(stats.distanceM) : '–'} />
          <StatTile
            label="Area covered"
            value={stats && (stats.areaWidthM > 0 || stats.areaHeightM > 0)
              ? `${stats.areaWidthM.toFixed(1)} × ${stats.areaHeightM.toFixed(1)} m`
              : '–'}
          />
          <StatTile label="Top speed" value={stats ? `${stats.maxSpeedMps.toFixed(2)} m/s` : '–'} />
          <StatTile label="Avg speed" value={stats ? `${stats.avgSpeedMps.toFixed(2)} m/s` : '–'} />
          <StatTile label="Collisions" value={stats ? String(stats.collisions) : '–'} />
          <StatTile label="Marks" value={stats ? String(stats.marks) : '–'} />
        </View>
      </View>

      {markEntries.length > 0 && (
        <View style={styles.chips}>
          {markEntries.map(([markLabel, count]) => (
            <View key={markLabel} style={styles.chip}>
              <Label color={colors.cream}>{markLabel} ×{count}</Label>
            </View>
          ))}
        </View>
      )}

      <View style={styles.rail}><Rail /></View>

      <View style={styles.section}>
        {stats && stats.modes.length > 0 && (
          <MetaLine label="Modes" value={stats.modes.join(', ')} />
        )}
        {stats && (stats.batteryStartV !== null || endPower) && (
          <MetaLine
            label="Battery"
            value={[
              stats.batteryStartV !== null ? `${stats.batteryStartV.toFixed(2)} V` : null,
              endPower ? endPower.label : null,
            ].filter(Boolean).join(' → ')}
          />
        )}
        {stats && (
          <MetaLine label="Telemetry" value={`${stats.sampleCount} samples · ${plural(stats.rxGapCount, 'BLE gap')}`} />
        )}
        <MetaLine
          label="Recording"
          value={[eventCount !== null ? plural(eventCount, 'event') : null, fileSize(bytes)].filter(Boolean).join(' · ')}
        />
        <Text maxFontSizeMultiplier={1.1} numberOfLines={1} ellipsizeMode="middle" style={styles.file}>{name}</Text>
      </View>

      <View style={styles.detailActions}>
        <Key label="Share" accessibilityLabel={`Share ${title}`} onPress={() => void runtime.shareSession(name)} />
        <Key label="Delete" accessibilityLabel={`Delete ${title}`} onPress={confirmDelete} />
      </View>
    </ScrollView>
  );
}

function StatTile({ label, value }: { label: string; value: string }) {
  return (
    <View accessible accessibilityLabel={`${label} ${value}`} style={styles.tile}>
      <Label>{label}</Label>
      <Reading maxFontSizeMultiplier={1.15} style={styles.tileValue}>{value}</Reading>
    </View>
  );
}

function MetaLine({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.metaRow}>
      <Label>{label}</Label>
      <Text maxFontSizeMultiplier={1.2} style={styles.metaValue}>{value}</Text>
    </View>
  );
}

function Empty() {
  return (
    <View style={styles.empty}>
      <Text style={styles.title}>No recordings yet</Text>
      <Body>Connect BB-8, press Record, and drive. Each recording adds to your history and appears here.</Body>
    </View>
  );
}

function shortDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getDate()}/${date.getMonth() + 1}`;
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  tabsWrap: { paddingHorizontal: EDGE, paddingTop: 10, paddingBottom: 6 },
  tabs: {
    flexDirection: 'row',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.lineDim,
    padding: 3,
    gap: 4,
  },
  tab: { flex: 1, minHeight: 38, alignItems: 'center', justifyContent: 'center' },
  tabSelected: { backgroundColor: colors.cream },
  tabPressed: { backgroundColor: colors.pressed },
  tabLabel: { color: colors.text, fontFamily: fonts.medium, fontSize: 14, lineHeight: 18 },
  tabLabelSelected: { color: colors.inkOnCream, fontFamily: fonts.bold },
  scroll: { flexGrow: 1, paddingBottom: space.md },
  history: { paddingTop: 4 },
  section: { paddingHorizontal: EDGE, paddingVertical: 12, gap: 10 },
  sectionHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  tile: {
    width: '48%',
    flexGrow: 1,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.lineDim,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 3,
  },
  tileValue: { fontSize: 20, lineHeight: 24 },
  records: { paddingTop: 2 },
  highlight: { color: colors.cream, fontFamily: fonts.medium },
  bars: { flexDirection: 'row', alignItems: 'flex-end', gap: 6, height: 112, paddingTop: 8 },
  barCol: { flex: 1, alignItems: 'center', gap: 4, height: '100%' },
  barValue: { color: colors.muted, fontFamily: fonts.regular, fontSize: 10, lineHeight: 12, fontVariant: ['tabular-nums'] },
  barTrack: {
    flex: 1,
    width: '100%',
    maxWidth: 28,
    justifyContent: 'flex-end',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.lineDim,
    padding: 2,
  },
  barFill: { width: '100%', backgroundColor: colors.cyan },
  barDay: { color: colors.muted, fontFamily: fonts.regular, fontSize: 10, lineHeight: 13 },
  rail: { paddingHorizontal: EDGE },
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
    minHeight: touchTarget + 12,
    paddingHorizontal: EDGE,
    paddingVertical: 12,
  },
  rowPressed: { backgroundColor: colors.panel },
  sessionMain: { flex: 1, gap: 2 },
  title: { color: colors.white, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  detail: { color: colors.muted, fontFamily: fonts.regular, fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  detailScroll: { paddingBottom: space.lg },
  detailTop: { paddingHorizontal: EDGE, paddingVertical: 10, gap: 4 },
  backBtn: { alignSelf: 'flex-start', minHeight: 36, justifyContent: 'center' },
  detailTitle: { color: colors.white, fontFamily: fonts.medium, fontSize: 20, lineHeight: 26 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, paddingHorizontal: EDGE, paddingBottom: 12 },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
  },
  metaRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: space.md },
  metaValue: { color: colors.text, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
  file: { color: colors.faint, fontFamily: fonts.regular, fontSize: 11, lineHeight: 16, marginTop: 4 },
  detailActions: { flexDirection: 'row', gap: space.sm, paddingHorizontal: EDGE, paddingTop: 4 },
  dimmed: { opacity: 0.5 },
  empty: { paddingHorizontal: EDGE, paddingVertical: space.lg, gap: space.xs },
});
