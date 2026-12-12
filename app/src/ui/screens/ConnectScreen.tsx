import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import type { ConnectionState } from '../../runtime';
import { Button } from '../components/Button';
import { Faceplate } from '../components/Faceplate';
import { Scope } from '../components/Scope';
import { TopBar } from '../components/TopBar';
import { Body } from '../components/Type';
import { connectionStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import type { SheetName } from '../sheets/Sheet';
import { colors, EDGE, space } from '../theme';

/**
 * No robot yet: find one and connect. The scope and the list show what is in reach; the dock, where
 * STOP and the dial will be, holds the one thing this screen is for. Bluetooth off, permissions and
 * reconnecting are banners in the notice slot, not repeated here.
 */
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
  const status = statusLine(connection, scanning, reconnecting);

  const connect = () => {
    if (connecting) void runtime.disconnect();
    else if (targetId) void runtime.connect(targetId);
  };

  return (
    <Faceplate
      topBar={(
        <TopBar
          title="Find your BB-8"
          trailing={(
            <Button
              variant="quiet"
              label="Menu"
              accessibilityLabel="Open the menu"
              onPress={() => onOpen('setup')}
              style={styles.menu}
            />
          )}
        />
      )}
      deck={{
        dock: (
          <View style={styles.dock}>
            {/* With nothing to connect to yet, scanning is the one thing to do. */}
            <Button
              variant={targetId || scanning ? 'secondary' : 'primary'}
              label={scanning ? 'Stop scan' : 'Scan'}
              accessibilityLabel={scanning ? 'Stop scanning' : 'Scan for BB-8'}
              disabled={connecting}
              size="large"
              onPress={() => void (scanning ? runtime.stopScan() : runtime.startScan())}
              style={targetId ? styles.scan : styles.wide}
            />
            {targetId !== undefined && (
              <Button
                variant="primary"
                size="large"
                label={connecting ? 'Cancel' : `Connect ${targetName}`}
                accessibilityLabel={connecting ? `${status?.text ?? ''} Cancel connecting to ${targetName}` : `Connect ${targetName}`}
                onPress={connect}
                style={styles.wide}
              />
            )}
          </View>
        ),
      }}
    >
      {status && (
        <Body accessibilityLiveRegion="polite" numberOfLines={1} color={status.color} style={styles.status}>
          {status.text}
        </Body>
      )}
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

/**
 * One line on what is happening. Work in progress reads in primary text, failures in danger. None
 * while reconnecting: the banner above says it, with its way out.
 */
function statusLine(connection: ConnectionState, scanning: boolean, reconnecting: boolean): { text: string; color: string } | null {
  if (reconnecting && connection.kind === 'disconnected') return null;
  if (scanning && !('deviceId' in connection)) return { text: 'Scanning nearby…', color: colors.cyan };
  const { label, color } = connectionStatus(connection);
  return { text: label, color: color === colors.warning ? colors.textPrimary : color };
}

const styles = StyleSheet.create({
  status: { paddingHorizontal: EDGE, paddingTop: space.md },
  // The quiet button's own padding would push its label off the 20 dp margin.
  menu: { marginRight: -12 },
  dock: { flexDirection: 'row', gap: space.sm },
  scan: { minWidth: 112 },
  wide: { flex: 1 },
});
