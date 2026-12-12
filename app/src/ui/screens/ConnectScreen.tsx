import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Button } from '../components/Button';
import { Faceplate } from '../components/Faceplate';
import { HeaderLink } from '../components/HeaderLink';
import { Scope } from '../components/Scope';
import { TopBar } from '../components/TopBar';
import { Body } from '../components/Type';
import { connectionStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import type { SheetName } from '../sheets/Sheet';
import { colors, EDGE, space } from '../theme';

export function ConnectScreen({ onOpen }: { onOpen: (sheet: SheetName) => void }) {
  const runtime = useRuntime();
  const scanning = useRuntimeSnapshot(snapshot => snapshot.scanning);
  const devices = useRuntimeSnapshot(snapshot => snapshot.devices);
  const connection = useRuntimeSnapshot(snapshot => snapshot.connection);
  const reconnecting = useRuntimeSnapshot(snapshot => snapshot.reconnecting);
  const [chosenId, setChosenId] = useState<string>();

  // The robot being connected, else the one tapped, else the strongest (runtime sorts by signal).
  const connectingId = 'deviceId' in connection ? connection.deviceId : undefined;
  const targetId = connectingId ?? devices.find(({ id }) => id === chosenId)?.id ?? devices[0]?.id;
  const targetName = devices.find(({ id }) => id === targetId)?.name ?? 'BB-8';
  const connecting = connectingId !== undefined;
  // The notice slot says a lost connection is being retried.
  const status = reconnecting && connection.kind === 'disconnected'
    ? { label: 'Reconnecting…', color: colors.warning } : connectionStatus(connection);

  const connect = () => {
    if (connecting) void runtime.disconnect();
    else if (targetId) void runtime.connect(targetId);
  };

  return (
    <Faceplate
      topBar={(
        <TopBar
          title="Find your BB-8"
          subtitle={(
            <Body accessibilityLiveRegion="polite" numberOfLines={1} color={scanning ? colors.cyan : status.color}>
              {scanning ? 'Scanning nearby…' : status.label}
            </Body>
          )}
        />
      )}
      deck={{
        dock: (
          <View style={styles.dock}>
            <Button
              variant="primary"
              size="large"
              label={connecting ? 'Cancel connecting' : `Connect ${targetName}`}
              disabled={!targetId}
              accessibilityLabel={connecting ? `${status.label} Cancel connecting to ${targetName}` : `Connect ${targetName}`}
              onPress={connect}
            />
            <Button
              label={scanning ? 'Stop scan' : 'Scan'}
              disabled={connecting}
              onPress={() => void (scanning ? runtime.stopScan() : runtime.startScan())}
            />
          </View>
        ),
      }}
    >
      <View style={styles.links}>
        <HeaderLink label="Stats" onPress={() => onOpen('sessions')} />
        <HeaderLink label="Diagnostics" onPress={() => onOpen('diagnostics')} />
      </View>
      <Scope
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
  links: { flexDirection: 'row', gap: space.lg, paddingHorizontal: EDGE },
  dock: { gap: space.sm },
});
