import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Disc } from '../components/Disc';
import { Faceplate } from '../components/Faceplate';
import { HeaderLink } from '../components/HeaderLink';
import { Tuner } from '../components/Tuner';
import { connectionStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import type { SheetName } from '../sheets/Sheet';
import { colors } from '../theme';

export function ConnectScreen({ onOpen }: { onOpen: (sheet: SheetName) => void }) {
  const runtime = useRuntime();
  const scanning = useRuntimeSnapshot(snapshot => snapshot.scanning);
  const devices = useRuntimeSnapshot(snapshot => snapshot.devices);
  const connection = useRuntimeSnapshot(snapshot => snapshot.connection);
  const [chosenId, setChosenId] = useState<string>();

  // The robot being connected, else the one tapped, else the strongest (runtime sorts by signal).
  const connectingId = 'deviceId' in connection ? connection.deviceId : undefined;
  const targetId = connectingId ?? devices.find(({ id }) => id === chosenId)?.id ?? devices[0]?.id;
  const targetName = devices.find(({ id }) => id === targetId)?.name ?? 'BB-8';
  const connecting = connectingId !== undefined;
  const status = connectionStatus(connection);

  const connect = () => {
    if (connecting) void runtime.disconnect();
    else if (targetId) void runtime.connect(targetId);
  };

  return (
    <Faceplate
      header={(
        <>
          <Text accessibilityRole="header" maxFontSizeMultiplier={1.3} style={styles.title}>Find your BB-8</Text>
          <View style={styles.status}>
            <Text
              accessibilityLiveRegion="polite"
              maxFontSizeMultiplier={1.3}
              style={[styles.statusText, { color: scanning ? colors.muted : status.color }]}
            >
              {scanning ? 'Scanning nearby…' : status.label}
            </Text>
            <HeaderLink label="Sessions" onPress={() => onOpen('sessions')} />
            <View style={styles.lastLink}>
              <HeaderLink label="Diagnostics" onPress={() => onOpen('diagnostics')} />
            </View>
          </View>
        </>
      )}
      main={size => (
        <Disc
          size={size}
          color={targetId ? colors.orange : colors.recess}
          pressedColor={colors.orangePressed}
          disabled={!targetId}
          accessibilityLabel={connecting ? `${status.label} Cancel connecting to ${targetName}` : `Connect ${targetName}`}
          accessibilityState={{ disabled: !targetId, busy: connecting }}
          onPress={connect}
        >
          <Text maxFontSizeMultiplier={1.2} style={[styles.connect, !targetId && styles.unavailable]}>
            {connecting ? status.label : 'Connect'}
          </Text>
          {(connecting || devices.length > 1) && (
            <Text maxFontSizeMultiplier={1.2} style={styles.connectDetail}>
              {connecting ? 'Tap to cancel' : targetName}
            </Text>
          )}
        </Disc>
      )}
      side={size => (
        <Disc
          size={size}
          color={connecting ? colors.recess : colors.ink}
          pressedColor={colors.inkPressed}
          disabled={connecting}
          accessibilityLabel={scanning ? 'Stop scan' : 'Scan'}
          accessibilityState={{ disabled: connecting }}
          onPress={() => void (scanning ? runtime.stopScan() : runtime.startScan())}
        >
          <Text maxFontSizeMultiplier={1.2} style={[styles.scan, connecting && styles.unavailable]}>
            {scanning ? 'Stop\nscan' : 'Scan'}
          </Text>
        </Disc>
      )}
    >
      <Tuner
        devices={devices}
        selectedId={targetId}
        scanning={scanning}
        disabled={connecting}
        onSelect={setChosenId}
      />
    </Faceplate>
  );
}

const styles = StyleSheet.create({
  title: { color: colors.ink, fontSize: 26, lineHeight: 32, fontWeight: '500', letterSpacing: -0.3 },
  status: { flexDirection: 'row', alignItems: 'flex-end' },
  statusText: { flex: 1, fontSize: 14, lineHeight: 20 },
  lastLink: { marginRight: -7 },
  connect: { color: colors.ink, fontSize: 26, lineHeight: 32, fontWeight: '500', letterSpacing: -0.3, textAlign: 'center' },
  connectDetail: { color: colors.ink, fontSize: 15, lineHeight: 20 },
  scan: { color: colors.bone, fontSize: 17, lineHeight: 21, fontWeight: '500', textAlign: 'center' },
  unavailable: { color: colors.muted },
});
