import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { RoomSummary } from '../../runtime';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { Notice } from '../components/Notice';
import { StageActions } from '../components/StageActions';
import { Body, Label, Small } from '../components/Type';
import { measure, moment } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, EDGE, fonts, maxFontSize, radius, space, type } from '../theme';

/** Which saved room the live map belongs to, if any. */
export function RoomsSubtitle() {
  const room = useRuntimeSnapshot(snapshot => snapshot.room);
  return <Small numberOfLines={1}>{room ? `This map: ${room.name}` : 'This map is not saved'}</Small>;
}

type Asking =
  | { kind: 'name' }
  | { kind: 'rename' | 'load' | 'delete'; room: RoomSummary };

const NAME_MAX = 40;
const SAVED_SHOWN_MS = 3000;

/**
 * Saved room maps (doc 07 §10, ADR-026). The list is the stage; Save is the action row's primary.
 * A row tap opens that room's actions (Load, Rename, Delete) under it, so no row carries buttons
 * until asked. Loading makes BB-8's spot home, so it asks for BB-8 on that room's home spot first;
 * a question shows in the row and its two answers borrow the action row.
 */
export function RoomsBody({ onBack }: { onBack: () => void }) {
  const runtime = useRuntime();
  const rooms = useRuntimeSnapshot(snapshot => snapshot.rooms);
  const room = useRuntimeSnapshot(snapshot => snapshot.room);
  const busy = useRuntimeSnapshot(snapshot => snapshot.roomBusy);
  const error = useRuntimeSnapshot(snapshot => snapshot.roomError);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    void runtime.refreshRooms();
  }, [runtime]);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(null), SAVED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [saved]);

  const answered = () => setAsking(null);
  const naming = asking?.kind === 'name' || asking?.kind === 'rename' ? asking : null;

  /** Saves, then says so once the runtime reports the room. */
  const save = (as?: string) => {
    answered();
    void runtime.saveRoom(as).then(() => {
      const { room: now, roomError } = runtime.getSnapshot();
      if (now && !roomError) setSaved(`Saved ${now.name}`);
    });
  };

  const submitName = () => {
    if (asking?.kind === 'rename') {
      const { id } = asking.room;
      answered();
      void runtime.renameRoom(id, name);
    } else save(name);
  };

  const confirm = () => {
    if (asking?.kind !== 'load' && asking?.kind !== 'delete') return;
    const { id } = asking.room;
    answered();
    setOpen(null);
    // Back to the map once it shows the loaded room; a failure stays here with its message.
    if (asking.kind === 'load') void runtime.loadRoom(id).then(() => runtime.getSnapshot().room?.id === id && onBack());
    else void runtime.deleteRoom(id);
  };

  const startNaming = () => {
    setName('');
    setOpen(null);
    setAsking({ kind: 'name' });
  };

  return (
    <View style={styles.root}>
      <ScrollView overScrollMode="never" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.scroll}>
        {error ? (
          <View style={styles.notice}><Notice severity="warning" text={error} /></View>
        ) : saved ? (
          <View style={styles.notice}><Notice severity="success" text={saved} /></View>
        ) : null}

        {naming && (
          <View style={styles.field}>
            <Label>{naming.kind === 'rename' ? `New name for ${naming.room.name}` : 'Name this room'}</Label>
            <TextInput
              autoFocus
              accessibilityLabel={naming.kind === 'rename' ? `New name for ${naming.room.name}` : 'Room name'}
              maxLength={NAME_MAX}
              placeholder={naming.kind === 'rename' ? naming.room.name : `Room ${rooms.length + 1}`}
              placeholderTextColor={colors.textDisabled}
              returnKeyType="done"
              selectionColor={colors.cream}
              cursorColor={colors.cream}
              maxFontSizeMultiplier={maxFontSize.body}
              style={styles.input}
              value={name}
              onChangeText={setName}
              onSubmitEditing={() => {
                if (naming.kind !== 'rename' || name.trim()) submitName();
              }}
            />
          </View>
        )}

        {rooms.length === 0 ? (
          !naming && (
            <EmptyState
              title="No saved rooms yet"
              body="Map a room, then save it here. Next time, put BB-8 on the same home spot, facing the same way, and load the room to keep adding to its map."
            />
          )
        ) : (
          <View style={naming ? styles.listUnder : styles.list}>
            {rooms.map(listed => (
              <RoomRow
                key={listed.id}
                room={listed}
                current={listed.id === room?.id}
                open={open === listed.id && !naming}
                asking={asking && asking.kind !== 'name' && asking.room.id === listed.id ? asking.kind : null}
                onToggle={() => {
                  answered();
                  setOpen(current => (current === listed.id ? null : listed.id));
                }}
                onLoad={() => setAsking({ kind: 'load', room: listed })}
                onRename={() => {
                  setName(listed.name);
                  setAsking({ kind: 'rename', room: listed });
                }}
                onDelete={() => setAsking({ kind: 'delete', room: listed })}
              />
            ))}
            {open === null && !asking && <Small style={styles.tip}>Tap a room to load, rename or delete it.</Small>}
          </View>
        )}
      </ScrollView>

      <StageActions>
        {naming ? (
          <>
            <Button label="Cancel" onPress={answered} style={styles.key} />
            <Button
              label={naming.kind === 'rename' ? 'Rename' : 'Save'}
              variant="primary"
              accessibilityLabel={naming.kind === 'rename' ? `Rename ${naming.room.name}` : 'Save the map as a new room'}
              disabled={busy || (naming.kind === 'rename' && !name.trim())}
              onPress={submitName}
              style={styles.key}
            />
          </>
        ) : asking?.kind === 'load' || asking?.kind === 'delete' ? (
          <>
            <Button label="Cancel" onPress={answered} style={styles.key} />
            <Button
              label={asking.kind === 'load' ? 'BB-8 is at home' : 'Delete'}
              variant={asking.kind === 'load' ? 'primary' : 'danger'}
              accessibilityLabel={asking.kind === 'load' ? `Load ${asking.room.name} with BB-8 at home` : `Delete ${asking.room.name}`}
              disabled={busy}
              onPress={confirm}
              style={styles.key}
            />
          </>
        ) : room ? (
          <>
            <Button label="Save as new" disabled={busy} onPress={startNaming} style={styles.key} />
            <Button
              label="Save"
              variant="primary"
              accessibilityLabel={`Save this map over ${room.name}`}
              disabled={busy}
              onPress={() => save()}
              style={styles.key}
            />
          </>
        ) : (
          <Button
            label="Save room"
            variant="primary"
            accessibilityLabel="Save this map as a room"
            disabled={busy}
            onPress={startNaming}
            style={styles.key}
          />
        )}
      </StageActions>
    </View>
  );
}

type RowProps = {
  room: RoomSummary;
  current: boolean;
  open: boolean;
  /** The question asked about this room, shown in its row; the answers are in the action row. */
  asking: Asking['kind'] | null;
  onToggle: () => void;
  onLoad: () => void;
  onRename: () => void;
  onDelete: () => void;
};

function RoomRow({ room, current, open, asking, onToggle, onLoad, onRename, onDelete }: RowProps) {
  const size = `${measure(room.widthM, 1)} × ${measure(room.heightM, 1)} m`;
  const question = asking === 'load'
    ? { ask: `Load ${room.name}?`, detail: `Put BB-8 on ${room.name}'s home spot, facing the way it faced there. Its map replaces this one.` }
    : asking === 'delete' ? { ask: `Delete ${room.name}?`, detail: 'The map you see now stays.' } : null;
  return (
    <View style={open && styles.roomOpen}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${room.name}${current ? ', current' : ''}, ${size}, saved ${moment(room.savedAtMs)}`}
        accessibilityHint={open ? 'Hides its actions' : 'Shows Load, Rename and Delete'}
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <View style={styles.text}>
          <Body color={colors.textPrimary} numberOfLines={1}>{room.name}</Body>
          <Small numberOfLines={1}>{`${size}, saved ${moment(room.savedAtMs)}`}</Small>
        </View>
        {current && (
          <View style={styles.current}>
            <View style={styles.currentMark} />
            <Label color={colors.cream}>Current</Label>
          </View>
        )}
      </Pressable>
      {open && (question ? (
        <View accessible accessibilityLiveRegion="polite" style={styles.question}>
          <Body color={colors.textPrimary}>{question.ask}</Body>
          <Small>{question.detail}</Small>
        </View>
      ) : (
        <View style={styles.actions}>
          <RowAction label="Load" spoken={`Load ${room.name}`} onPress={onLoad} />
          <RowAction label="Rename" spoken={`Rename ${room.name}`} onPress={onRename} />
          <RowAction label="Delete" spoken={`Delete ${room.name}`} color={colors.danger} onPress={onDelete} />
        </View>
      ))}
    </View>
  );
}

type ActionProps = { label: string; spoken: string; color?: string; onPress: () => void };

/** A quiet action under an open row. A Pressable: the list scrolls. */
function RowAction({ label, spoken, color = colors.textPrimary, onPress }: ActionProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spoken}
      onPress={onPress}
      style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
    >
      <Text maxFontSizeMultiplier={maxFontSize.button} numberOfLines={1} style={[type.button, { color }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scroll: { flexGrow: 1, paddingBottom: space.md },
  notice: { paddingHorizontal: EDGE, paddingTop: space.sm },
  field: { gap: space.xs, paddingHorizontal: EDGE, paddingTop: space.md },
  input: {
    minHeight: control.height, paddingHorizontal: 12, borderWidth: 1, borderColor: colors.cream, borderRadius: radius.control,
    backgroundColor: colors.sunk, color: colors.textPrimary, fontFamily: fonts.regular, fontSize: type.body.fontSize,
  },
  list: { paddingTop: space.sm },
  listUnder: { paddingTop: space.lg, opacity: 0.5 },
  roomOpen: { backgroundColor: colors.raised },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: space.md,
    minHeight: control.rowHeightTwoLine, paddingHorizontal: EDGE, paddingVertical: space.sm,
  },
  pressed: { backgroundColor: colors.raisedHigh },
  text: { flex: 1, gap: space.xxs },
  current: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  currentMark: { width: 6, height: 6, backgroundColor: colors.cream },
  question: { gap: space.xxs, paddingHorizontal: EDGE, paddingBottom: space.md },
  actions: { flexDirection: 'row', gap: space.xs, paddingHorizontal: EDGE - 12, paddingBottom: space.xs },
  action: { minHeight: control.height, justifyContent: 'center', paddingHorizontal: 12, borderRadius: radius.control },
  actionPressed: { backgroundColor: colors.raisedHigh },
  tip: { paddingHorizontal: EDGE, paddingTop: space.md },
  key: { flex: 1 },
});
