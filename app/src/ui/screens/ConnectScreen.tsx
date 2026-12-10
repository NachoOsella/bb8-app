import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Faceplate } from '../components/Faceplate';
import { HeaderLink } from '../components/HeaderLink';
import { HexButton } from '../components/HexButton';
import { Scope } from '../components/Scope';
import { Body, Title } from '../components/Type';
import { connectionStatus } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import type { SheetName } from '../sheets/Sheet';
import { colors, fonts, space } from '../theme';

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
  const status = reconnecting && connection.kind === 'disconnected'
    ? { label: 'Connection lost \u2014 reconnecting…', color: colors.warning } : connectionStatus(connection);

  const connect = () => {
    if (connecting) void runtime.disconnect();
    else if (targetId) void runtime.connect(targetId);
  };

  return (
    <Faceplate
      header={(
        <>
          <Title>Find your BB-8</Title>
          <Body accessibilityLiveRegion="polite" color={scanning ? colors.cyan : status.color}>
            {scanning ? 'Scanning nearby…' : status.label}
          </Body>
          <View style={styles.links}>
            <HeaderLink label="Stats" onPress={() => onOpen('sessions')} />
            <HeaderLink label="Diagnostics" onPress={() => onOpen('diagnostics')} />
          </View>
        </>
      )}
      main={size => (
        <HexButton
          size={size}
          fill={targetId ? colors.coralDeep : colors.panel}
          pressedFill={colors.coralDim}
          stroke={targetId ? colors.cream : colors.lineDim}
          disabled={!targetId}
          accessibilityLabel={connecting ? `${status.label} Cancel connecting to ${targetName}` : `Connect ${targetName}`}
          accessibilityState={{ disabled: !targetId, busy: connecting }}
          onPress={connect}
        >
          <Text maxFontSizeMultiplier={1.2} style={[styles.connect, !targetId && styles.unavailable]}>
            {connecting ? status.label : 'Connect'}
          </Text>
          {targetId && (
            <Body maxFontSizeMultiplier={1.2} color={colors.cream}>{connecting ? 'Tap to cancel' : targetName}</Body>
          )}
        </HexButton>
      )}
      side={size => (
        <HexButton
          size={size}
          fill={colors.panel}
          pressedFill={colors.pressed}
          stroke={connecting ? colors.lineDim : colors.cyan}
          disabled={connecting}
          accessibilityLabel={scanning ? 'Stop scan' : 'Scan'}
          accessibilityState={{ disabled: connecting }}
          onPress={() => void (scanning ? runtime.stopScan() : runtime.startScan())}
        >
          <Text maxFontSizeMultiplier={1.2} style={[styles.scan, connecting && styles.unavailable]}>
            {scanning ? 'Stop\nscan' : 'Scan'}
          </Text>
        </HexButton>
      )}
    >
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
  links: { flexDirection: 'row', gap: space.lg, marginTop: space.xs },
  connect: { color: colors.white, fontFamily: fonts.medium, fontSize: 28, lineHeight: 34, textAlign: 'center' },
  scan: { color: colors.white, fontFamily: fonts.medium, fontSize: 17, lineHeight: 21, textAlign: 'center' },
  unavailable: { color: colors.muted },
});
