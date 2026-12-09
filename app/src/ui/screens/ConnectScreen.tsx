import { ActivityIndicator, FlatList, StyleSheet, Text, View } from 'react-native';
import type { ConnectionState, DeviceInfo } from '../../runtime';
import { Button } from '../components/Button';
import { connectionStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, radius, space } from '../theme';

export function ConnectScreen() {
  const runtime = useRuntime();
  const scanning = useRuntimeSnapshot(snapshot => snapshot.scanning);
  const devices = useRuntimeSnapshot(snapshot => snapshot.devices);
  const connection = useRuntimeSnapshot(snapshot => snapshot.connection);
  const free = connection.kind === 'idle' || connection.kind === 'disconnected';

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>Find your BB-8</Text>
        <View accessibilityLiveRegion="polite" style={styles.scanStatus}>
          {scanning && <ActivityIndicator size="small" color={colors.accent} />}
          <Text style={styles.muted}>
            {scanning ? 'Scanning nearby…' : free ? 'Not scanning' : 'Disconnect to scan again'}
          </Text>
        </View>
        {scanning
          ? <Button label="Stop scan" onPress={() => void runtime.stopScan()} />
          : <Button label="Scan" primary disabled={!free} onPress={() => void runtime.startScan()} />}
      </View>
      <FlatList
        data={devices}
        keyExtractor={device => device.id}
        renderItem={({ item }) => (
          <DeviceRow
            device={item}
            connection={connection}
            onConnect={() => void runtime.connect(item.id)}
            onDisconnect={() => void runtime.disconnect()}
          />
        )}
        ListEmptyComponent={<EmptyState scanning={scanning} />}
        contentContainerStyle={styles.list}
      />
    </View>
  );
}

function EmptyState({ scanning }: { scanning: boolean }) {
  return (
    <View style={styles.empty}>
      <Text style={styles.emptyTitle}>{scanning ? 'Looking for BB-8…' : 'No BB-8 found yet'}</Text>
      <Text style={styles.emptyText}>
        Wake BB-8, keep it close to your phone, and {scanning ? 'wait for it to appear here.' : 'tap Scan.'}
      </Text>
    </View>
  );
}

type DeviceRowProps = {
  device: DeviceInfo;
  connection: ConnectionState;
  onConnect: () => void;
  onDisconnect: () => void;
};

function DeviceRow({ device, connection, onConnect, onDisconnect }: DeviceRowProps) {
  const active = 'deviceId' in connection;
  const current = active && connection.deviceId === device.id;
  const name = device.name ?? 'BB-8';
  const action = !current ? 'Connect' : connection.kind === 'ready' ? 'Disconnect' : 'Cancel';

  return (
    <View style={[styles.device, current && styles.currentDevice]}>
      <View style={styles.deviceInfo}>
        <Text style={styles.deviceName}>{name}</Text>
        <Text style={styles.muted}>{device.id}</Text>
        {current && <Text style={styles.state}>{connectionStatus(connection).label}</Text>}
        <Signal rssi={device.rssi} />
      </View>
      <Button
        label={action}
        accessibilityLabel={`${action} ${name}`}
        primary={!current}
        disabled={active && !current}
        onPress={current ? onDisconnect : onConnect}
      />
    </View>
  );
}

const BAR_THRESHOLDS_DBM = [-Infinity, -85, -75, -65];

function Signal({ rssi }: { rssi: number | null }) {
  return (
    <View accessible accessibilityLabel={rssi === null ? 'Signal unknown' : `Signal ${rssi} dBm`} style={styles.signal}>
      {BAR_THRESHOLDS_DBM.map((threshold, index) => (
        <View
          key={threshold}
          style={[
            styles.bar, { height: 5 + index * 3 },
            rssi !== null && rssi >= threshold && styles.barOn,
          ]}
        />
      ))}
      <Text style={styles.rssi}>{rssi === null ? 'Signal unknown' : `${rssi} dBm`}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { padding: space.md, gap: space.sm },
  title: { color: colors.text, fontSize: 22, fontWeight: '700' },
  scanStatus: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  muted: { color: colors.muted, fontSize: 13 },
  list: { flexGrow: 1, paddingHorizontal: space.md, paddingBottom: space.lg, gap: space.sm },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.lg, gap: space.sm },
  emptyTitle: { color: colors.text, fontSize: 17, fontWeight: '600' },
  emptyText: { color: colors.muted, fontSize: 15, lineHeight: 22, textAlign: 'center', maxWidth: 300 },
  device: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.md,
    borderRadius: radius.card, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card,
  },
  currentDevice: { borderColor: colors.accent },
  deviceInfo: { flex: 1, gap: space.xs },
  deviceName: { color: colors.text, fontSize: 17, fontWeight: '600' },
  state: { color: colors.text, fontSize: 13, fontWeight: '600' },
  signal: { flexDirection: 'row', alignItems: 'flex-end', gap: 3 },
  bar: { width: 4, borderRadius: 1, backgroundColor: colors.border },
  barOn: { backgroundColor: colors.accent },
  rssi: { color: colors.muted, fontSize: 12, lineHeight: 14, marginLeft: space.xs, fontVariant: ['tabular-nums'] },
});
