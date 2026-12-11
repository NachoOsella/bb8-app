import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { GESTURE_NAMES, RECIPE_NAMES, type GestureName, type RecipeName } from '../../runtime';
import { Key } from '../components/Key';
import { Rail } from '../components/Rail';
import { Body, Label } from '../components/Type';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, fonts, space, touchTarget } from '../theme';

const SOUND_LABELS: Record<RecipeName, string> = {
  chirpHappy: 'Happy', ouch: 'Ouch', curious: 'Curious', confused: 'Confused', relief: 'Relief', boot: 'Hello', sleepy: 'Sleepy',
};
const GESTURE_LABELS: Record<GestureName, string> = { lookAround: 'Look around', nod: 'Nod', shakeNo: 'Shake no', shiver: 'Shiver' };

function moodWords({ valence, arousal, confusion }: { valence: number; arousal: number; confusion: number }): string {
  if (confusion > 0.5) return 'Confused';
  if (valence > 0.3) return arousal > 0.5 ? 'Excited' : 'Happy';
  if (valence < -0.3) return arousal > 0.5 ? 'Annoyed' : 'Glum';
  return arousal > 0.5 ? 'Alert' : 'Calm';
}

export function PersonalitySubtitle() {
  const mood = useRuntimeSnapshot(snapshot => snapshot.mood);
  const sounds = useRuntimeSnapshot(snapshot => snapshot.expression.sounds);
  return (
    <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.subtitle}>
      Mood: {moodWords(mood)} · Sounds {sounds ? 'on' : 'off'}
    </Text>
  );
}

export function PersonalityBody() {
  const runtime = useRuntime();
  const settings = useRuntimeSnapshot(snapshot => snapshot.expression);
  const gesture = useRuntimeSnapshot(snapshot => snapshot.gesture);
  const audioAvailable = useRuntimeSnapshot(snapshot => snapshot.audioAvailable);
  const volume = Math.round(settings.volume * 10);

  const toggle = (label: string, detail: string, on: boolean, change: () => void) => (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: on }}
      onPress={change}
      style={({ pressed }) => [styles.toggleRow, pressed && styles.pressed]}
    >
      <View style={styles.toggleText}>
        <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>{label}</Text>
        <Body>{detail}</Body>
      </View>
      <View style={[styles.pill, on && styles.pillOn]}>
        <Label color={on ? colors.inkOnCream : colors.muted}>{on ? 'On' : 'Off'}</Label>
      </View>
    </Pressable>
  );

  return (
    <ScrollView overScrollMode="never" contentContainerStyle={styles.content}>
      <View style={styles.list}>
        {toggle('Sounds', audioAvailable ? 'From the phone: BB-8 has no speaker.' : 'This build cannot play sound.',
          settings.sounds, () => runtime.setExpression({ sounds: !settings.sounds }))}
        <View style={styles.volumeRow}>
          <Text maxFontSizeMultiplier={1.2} style={styles.rowTitle}>Volume {volume * 10}%</Text>
          <View style={styles.volumeKeys}>
            <Key label="−" accessibilityLabel="Quieter" disabled={volume <= 0}
              onPress={() => runtime.setExpression({ volume: (volume - 1) / 10 })} />
            <Key label="+" accessibilityLabel="Louder" disabled={volume >= 10}
              onPress={() => runtime.setExpression({ volume: (volume + 1) / 10 })} />
          </View>
        </View>
        {toggle('Light flashes', 'A short flash on bumps, discoveries and arrivals.', settings.lights,
          () => runtime.setExpression({ lights: !settings.lights }))}
        {toggle('Gestures after autonomy', 'Nods on arrival, shakes no when it gives up.', settings.gestures,
          () => runtime.setExpression({ gestures: !settings.gestures }))}
      </View>

      <View style={styles.rail}><Rail /></View>

      <View style={styles.section}>
        <Label color={colors.muted}>Play a sound</Label>
        <View style={styles.grid}>
          {RECIPE_NAMES.map(recipe => (
            <View key={recipe} style={styles.cell}>
              <Key label={SOUND_LABELS[recipe]} disabled={!audioAvailable} onPress={() => runtime.playSound(recipe)} />
            </View>
          ))}
        </View>
      </View>

      <View style={styles.rail}><Rail /></View>

      <View style={styles.section}>
        <Label color={colors.muted}>Play a gesture</Label>
        <Body>BB-8 moves only when you are not driving and the map shows room around it; otherwise it only lights up and sounds.</Body>
        <View style={styles.grid}>
          {GESTURE_NAMES.map(name => (
            <View key={name} style={styles.cell}>
              <Key label={GESTURE_LABELS[name]} latched={gesture?.split(':')[0] === name}
                onPress={() => gesture?.split(':')[0] === name ? runtime.cancelGesture() : runtime.playGesture(name)} />
            </View>
          ))}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { paddingVertical: 6 },
  list: { paddingVertical: 8, gap: 4 },
  section: { paddingHorizontal: EDGE, paddingVertical: 14, gap: 10 },
  rail: { paddingHorizontal: EDGE },
  subtitle: { color: colors.muted, fontFamily: fonts.regular, fontSize: 14, lineHeight: 20 },
  toggleRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md,
    minHeight: touchTarget, paddingHorizontal: EDGE, paddingVertical: 6,
  },
  volumeRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md,
    minHeight: touchTarget, paddingHorizontal: EDGE,
  },
  volumeKeys: { flexDirection: 'row', width: 132 },
  toggleText: { flex: 1, gap: 2 },
  rowTitle: { color: colors.white, fontFamily: fonts.medium, fontSize: 16, lineHeight: 22 },
  pressed: { opacity: 0.65 },
  pill: { paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.panel },
  pillOn: { borderColor: colors.cream, backgroundColor: colors.cream },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4 },
  cell: { width: '50%', flexDirection: 'row', paddingHorizontal: 4, paddingVertical: 4 },
});
