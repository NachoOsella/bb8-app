import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { RoomSummary } from '../../runtime';
import { Key } from '../components/Key';
import { Rail } from '../components/Rail';
import { Body, Label } from '../components/Type';
import { measure, moment } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';

/** Which saved room the live map belongs to, if any. */
export function RoomsSubtitle() {
  const room = useRuntimeSnapshot(snapshot => snapshot.room);
  return (
    <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.detail}>
      {room ? `This map: ${room.name}` : 'This map is not saved'}
    </Text>
  );
}

type Asking = { kind: 'name' } | { kind: 'load' | 'delete'; room: RoomSummary };

/**
 * Saved room maps (doc 07 §10). Loading one makes BB-8's spot home, so it asks for BB-8 at home first;
 * saving again adds this session's map to the same room.
 */
export function RoomsBody({ onBack }: { onBack: () => void }) {
  const runtime = useRuntime();
  const rooms = useRuntimeSnapshot(snapshot => snapshot.rooms);
  const room = useRuntimeSnapshot(snapshot => snapshot.room);
  const busy = useRuntimeSnapshot(snapshot => snapshot.roomBusy);
  const error = useRuntimeSnapshot(snapshot => snapshot.roomError);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [name, setName] = useState('');

  useEffect(() => {
    void runtime.refreshRooms();
  }, [runtime]);

  const answered = () => setAsking(null);

  return (
    <View style={styles.root}>
      <View style={styles.top}>
        {asking?.kind === 'name' ? (
          <>
            <TextInput
              autoFocus
              accessibilityLabel="Room name"
              maxLength={40}
              placeholder={`Room ${rooms.length + 1}`}
              placeholderTextColor={colors.faint}
              returnKeyType="done"
              selectionColor={colors.cream}
              style={styles.input}
              value={name}
              onChangeText={setName}
              onSubmitEditing={() => {
                answered();
                void runtime.saveRoom(name);
              }}
            />
            <View style={styles.row}>
              <Key label="Cancel" onPress={answered} />
              <Key
                label="Save"
                accessibilityLabel="Save the map as a new room"
                disabled={busy}
                onPress={() => {
                  answered();
                  void runtime.saveRoom(name);
                }}
              />
            </View>
          </>
        ) : asking ? (
          <>
            <Body color={colors.text}>
              {asking.kind === 'load'
                ? `Put BB-8 on ${asking.room.name}'s home spot, facing the way it faced there. Its map replaces this one.`
                : `Delete ${asking.room.name}? The live map stays.`}
            </Body>
            <View style={styles.row}>
              <Key label="Cancel" onPress={answered} />
              <Key
                label={asking.kind === 'load' ? 'BB-8 is at home' : 'Delete'}
                accessibilityLabel={asking.kind === 'load' ? `Load ${asking.room.name} with BB-8 at home` : `Delete ${asking.room.name}`}
                disabled={busy}
                onPress={() => {
                  answered();
                  const { id } = asking.room;
                  // Back to the map once it shows the loaded room; a failure stays here with its message.
                  if (asking.kind === 'load') void runtime.loadRoom(id).then(() => runtime.getSnapshot().room?.id === id && onBack());
                  else void runtime.deleteRoom(asking.room.id);
                }}
              />
            </View>
          </>
        ) : (
          <View style={styles.row}>
            <Key label="Map" accessibilityLabel="Back to the map" onPress={onBack} />
            {room && (
              <Key
                label="Save"
                accessibilityLabel={`Save this map over ${room.name}`}
                disabled={busy}
                onPress={() => void runtime.saveRoom()}
              />
            )}
            <Key
              label={room ? 'Save as new' : 'Save room'}
              disabled={busy}
              onPress={() => {
                setName('');
                setAsking({ kind: 'name' });
              }}
            />
          </View>
        )}
        {error && <Body color={colors.danger}>{error}</Body>}
      </View>

      <ScrollView overScrollMode="never" contentContainerStyle={styles.scroll}>
        {rooms.length === 0 ? (
          <View style={styles.empty}>
            <Body>
              No saved rooms. Map a room, then save it here. Next time, put BB-8 at the same home spot
              facing the same way and load it to keep adding to that map.
            </Body>
          </View>
        ) : rooms.map((saved, index) => (
          <View key={saved.id}>
            {index > 0 && <View style={styles.rail}><Rail /></View>}
            <RoomRow
              room={saved}
              current={saved.id === room?.id}
              onLoad={() => setAsking({ kind: 'load', room: saved })}
              onDelete={() => setAsking({ kind: 'delete', room: saved })}
            />
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

type RowProps = { room: RoomSummary; current: boolean; onLoad: () => void; onDelete: () => void };

function RoomRow({ room, current, onLoad, onDelete }: RowProps) {
  const size = `${measure(room.widthM, 1)} × ${measure(room.heightM, 1)} m`;
  return (
    <View style={styles.roomRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Load ${room.name}, saved ${moment(room.savedAtMs)}`}
        onPress={onLoad}
        style={({ pressed }) => [styles.main, pressed && styles.pressed]}
      >
        <Text maxFontSizeMultiplier={1.25} numberOfLines={1} style={styles.title}>{room.name}</Text>
        <Text maxFontSizeMultiplier={1.2} numberOfLines={1} style={styles.detail}>
          {`Saved ${moment(room.savedAtMs)} · ${size}`}
        </Text>
      </Pressable>
      {current && <Label color={colors.cream}>Live</Label>}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Delete ${room.name}`}
        hitSlop={8}
        onPress={onDelete}
        style={({ pressed }) => [styles.delete, pressed && styles.pressed]}
      >
        <Label color={colors.danger}>Delete</Label>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  top: { gap: space.sm, paddingHorizontal: EDGE, paddingVertical: space.sm },
  row: { flexDirection: 'row', gap: space.sm },
  input: {
    minHeight: touchTarget, paddingHorizontal: 12, borderWidth: 1.5, borderColor: colors.line,
    backgroundColor: colors.well, color: colors.white, fontFamily: fonts.regular, fontSize: 16,
  },
  scroll: { flexGrow: 1, paddingBottom: space.md },
  empty: { paddingHorizontal: EDGE, paddingVertical: space.md },
  rail: { paddingHorizontal: EDGE },
  roomRow: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: touchTarget + 12, paddingHorizontal: EDGE,
  },
  main: { flex: 1, gap: 2, paddingVertical: 12 },
  pressed: { backgroundColor: colors.panel },
  delete: { minHeight: touchTarget, justifyContent: 'center', paddingHorizontal: 4 },
  title: { color: colors.white, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  detail: { color: colors.muted, fontFamily: fonts.regular, fontSize: 13, lineHeight: 18 },
});
