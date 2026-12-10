import { useEffect, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import type { SessionSummary } from '../../runtime';
import { Rail } from '../components/Rail';
import { duration, fileSize, moment, plural } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';

export function SessionsSubtitle() {
  const sessions = useRuntimeSnapshot(snapshot => snapshot.sessions);
  const bytes = sessions.reduce((total, session) => total + session.bytes, 0);
  return (
    <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.detail}>
      {sessions.length ? `${plural(sessions.length, 'recording')}, ${fileSize(bytes)}` : 'Saved on this phone'}
    </Text>
  );
}

export function SessionsBody() {
  const runtime = useRuntime();
  const sessions = useRuntimeSnapshot(snapshot => snapshot.sessions);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    void runtime.refreshSessions().finally(() => setLoaded(true));
  }, [runtime]);

  return (
    <FlatList
      data={sessions}
      keyExtractor={session => session.name}
      renderItem={({ item }) => <Session session={item} />}
      ItemSeparatorComponent={Separator}
      ListEmptyComponent={loaded ? <Empty /> : undefined}
      contentContainerStyle={styles.list}
    />
  );
}

function Session({ session }: { session: SessionSummary }) {
  const runtime = useRuntime();
  const { name, label, startedAtMs, durationMs, eventCount, bytes } = session;
  const started = startedAtMs === null ? null : moment(startedAtMs);
  const title = label ?? started ?? name;
  const facts = [
    label ? started : null,
    durationMs === null ? 'Cut short' : duration(durationMs),
    eventCount === null ? null : plural(eventCount, 'event'),
    fileSize(bytes),
  ].filter(fact => fact !== null).join(', ');

  const confirmDelete = () => {
    Alert.alert('Delete this recording?', `${title} will be removed from this phone.`, [
      { text: 'Keep', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void runtime.deleteSession(name) },
    ], { cancelable: true });
  };

  return (
    <View style={styles.session}>
      <Text maxFontSizeMultiplier={1.3} numberOfLines={2} style={styles.title}>{title}</Text>
      <Text maxFontSizeMultiplier={1.3} style={styles.detail}>{facts}</Text>
      <View style={styles.actions}>
        <Text maxFontSizeMultiplier={1.15} numberOfLines={1} ellipsizeMode="middle" style={styles.file}>{name}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Share ${title}`}
          onPress={() => void runtime.shareSession(name)}
          style={({ pressed }) => [styles.action, pressed && styles.dimmed]}
        >
          <Text maxFontSizeMultiplier={1.3} style={styles.share}>Share</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Delete ${title}`}
          onPress={confirmDelete}
          style={({ pressed }) => [styles.action, styles.lastAction, pressed && styles.dimmed]}
        >
          <Text maxFontSizeMultiplier={1.3} style={styles.delete}>Delete</Text>
        </Pressable>
      </View>
    </View>
  );
}

const Separator = () => <View style={styles.separator}><Rail /></View>;

function Empty() {
  return (
    <View style={styles.empty}>
      <Text style={styles.title}>No recordings yet</Text>
      <Text style={styles.detail}>Connect BB-8, press Record, and drive. Each recording shows up here, ready to share.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  list: { flexGrow: 1 },
  separator: { paddingHorizontal: EDGE },
  session: { paddingHorizontal: EDGE, paddingTop: 12 },
  title: { color: colors.white, fontFamily: fonts.medium, fontSize: 18, lineHeight: 24 },
  detail: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
  actions: { flexDirection: 'row', alignItems: 'center' },
  file: { flex: 1, color: colors.muted, fontFamily: fonts.regular, fontSize: 12, lineHeight: 16 },
  action: { minWidth: touchTarget, minHeight: touchTarget, justifyContent: 'center', paddingHorizontal: 12 },
  lastAction: { marginRight: -12 },
  dimmed: { opacity: 0.5 },
  share: { color: colors.cream, fontFamily: fonts.medium, fontSize: 15, lineHeight: 20 },
  delete: { color: colors.danger, fontFamily: fonts.medium, fontSize: 15, lineHeight: 20 },
  empty: { paddingHorizontal: EDGE, paddingVertical: space.lg, gap: space.xs },
});
