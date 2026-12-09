import { useEffect, useState } from 'react';
import { Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { Button } from './components/Button';
import { connectionStatus, errorMessage, powerStatus } from './format';
import { useRuntime, useRuntimeSnapshot } from './hooks/useRuntime';
import { ConnectScreen } from './screens/ConnectScreen';
import { DriveScreen } from './screens/DriveScreen';
import { colors, radius, space, touchTarget } from './theme';

const TABS = [
  { key: 'connect', label: 'Connect' },
  { key: 'drive', label: 'Drive' },
] as const;
type Tab = (typeof TABS)[number]['key'];

// Expo draws edge-to-edge and React Native exposes no bottom inset on Android, so reserve
// the height of the three-button bar: STOP must never sit under system navigation.
const BOTTOM_INSET = 48;

export function AppShell() {
  const [tab, setTab] = useState<Tab>('connect');
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');

  useEffect(() => {
    if (ready) setTab('drive');
  }, [ready]);

  return (
    <View style={styles.shell}>
      <RobotStatus />
      <View accessibilityRole="tablist" style={styles.tabs}>
        {TABS.map(({ key, label }) => {
          const selected = key === tab;
          return (
            <Pressable
              key={key}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => setTab(key)}
              style={({ pressed }) => [styles.tab, selected && styles.tabSelected, pressed && styles.pressed]}
            >
              <Text style={[styles.tabText, selected && styles.tabTextSelected]}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
      <ErrorBanner />
      {tab === 'connect' ? <ConnectScreen /> : <DriveScreen onConnectPress={() => setTab('connect')} />}
    </View>
  );
}

function RobotStatus() {
  const connection = useRuntimeSnapshot(snapshot => snapshot.connection);
  const device = useRuntimeSnapshot(snapshot => snapshot.connectedDevice);
  const battery = useRuntimeSnapshot(snapshot => snapshot.battery);
  const status = connectionStatus(connection);
  const power = battery && powerStatus(battery);

  return (
    <View style={styles.status}>
      <View style={[styles.dot, { backgroundColor: status.color }]} />
      <View style={styles.robot}>
        <Text numberOfLines={1} style={styles.robotName}>{device ? device.name ?? device.id : 'BB-8'}</Text>
        <Text accessibilityLiveRegion="polite" style={styles.statusText}>{status.label}</Text>
      </View>
      {battery && power && (
        <View
          accessible
          accessibilityLabel={`Battery ${power.label}, ${battery.voltage.toFixed(2)} volts`}
          style={[styles.battery, { borderColor: power.color }]}
        >
          <Text style={[styles.batteryText, { color: power.color }]}>
            {power.label} {battery.voltage.toFixed(2)} V
          </Text>
        </View>
      )}
    </View>
  );
}

function ErrorBanner() {
  const runtime = useRuntime();
  const error = useRuntimeSnapshot(snapshot => snapshot.lastError);
  if (!error) return null;

  return (
    <View accessibilityLiveRegion="assertive" style={styles.error}>
      <Text style={styles.errorText}>{errorMessage(error)}</Text>
      <Button label="Dismiss" onPress={() => runtime.clearError()} />
    </View>
  );
}

const styles = StyleSheet.create({
  shell: {
    flex: 1, backgroundColor: colors.background,
    paddingTop: StatusBar.currentHeight ?? 0, paddingBottom: BOTTOM_INSET,
  },
  status: {
    flexDirection: 'row', alignItems: 'center', gap: space.sm,
    paddingHorizontal: space.md, paddingVertical: space.sm,
  },
  dot: { width: 10, height: 10, borderRadius: 5 },
  robot: { flex: 1 },
  robotName: { color: colors.text, fontSize: 16, fontWeight: '700' },
  statusText: { color: colors.muted, fontSize: 13 },
  battery: { paddingHorizontal: 10, paddingVertical: space.xs, borderRadius: radius.control, borderWidth: 1 },
  batteryText: { fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  tabs: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: colors.border },
  tab: {
    flex: 1, minHeight: touchTarget, alignItems: 'center', justifyContent: 'center',
    borderBottomWidth: 2, borderBottomColor: 'transparent',
  },
  tabSelected: { borderBottomColor: colors.accent },
  tabText: { color: colors.muted, fontSize: 15, fontWeight: '600' },
  tabTextSelected: { color: colors.text },
  pressed: { opacity: 0.75 },
  error: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, margin: space.md, marginBottom: 0,
    padding: 12, borderRadius: radius.card, borderWidth: 1, borderColor: colors.danger,
    backgroundColor: colors.dangerSurface,
  },
  errorText: { flex: 1, color: colors.text, fontSize: 14, lineHeight: 20 },
});
