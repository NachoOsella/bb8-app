import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { GESTURE_NAMES, RECIPE_NAMES, type GestureName, type RecipeName } from '../../runtime';
import { SectionHeading } from '../components/SectionHeading';
import { ToggleRow } from '../components/ToggleRow';
import { Body, Small } from '../components/Type';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, EDGE, maxFontSize, radius, space, type } from '../theme';

const SOUND_LABELS: Record<RecipeName, string> = {
  chirpHappy: 'Happy', ouch: 'Ouch', curious: 'Curious', confused: 'Confused', relief: 'Relief', boot: 'Hello', sleepy: 'Sleepy',
};
const GESTURE_LABELS: Record<GestureName, string> = { lookAround: 'Look around', nod: 'Nod', shakeNo: 'Shake no', shiver: 'Shiver' };

/** One word for BB-8's mood (doc 10), from valence, arousal and confusion. */
export function moodWord({ valence, arousal, confusion }: { valence: number; arousal: number; confusion: number }): string {
  if (confusion > 0.5) return 'Confused';
  if (valence > 0.3) return arousal > 0.5 ? 'Excited' : 'Happy';
  if (valence < -0.3) return arousal > 0.5 ? 'Annoyed' : 'Glum';
  return arousal > 0.5 ? 'Alert' : 'Calm';
}

/** The context line: a sentence, not a "Mood: Calm · Sounds on" pair. */
export function PersonalitySubtitle() {
  const mood = useRuntimeSnapshot(snapshot => moodWord(snapshot.mood));
  return <Small numberOfLines={1}>BB-8 feels {mood.toLowerCase()}</Small>;
}

/**
 * Settings on top, a playground below (ADR-027): how BB-8 reacts, then sounds and gestures to try.
 * The try-it buttons are quiet chips, not keys: they are for play, and the settings come first.
 */
export function PersonalityBody() {
  const runtime = useRuntime();
  const settings = useRuntimeSnapshot(snapshot => snapshot.expression);
  const gesture = useRuntimeSnapshot(snapshot => snapshot.gesture);
  const audioAvailable = useRuntimeSnapshot(snapshot => snapshot.audioAvailable);
  const playing = gesture?.split(':')[0] ?? null;

  return (
    <ScrollView overScrollMode="never" contentContainerStyle={styles.content}>
      <SectionHeading first>Reactions</SectionHeading>
      <ToggleRow
        title="Sounds"
        description={audioAvailable ? 'From the phone: BB-8 has no speaker.' : 'This build can\'t play sound.'}
        value={settings.sounds}
        onChange={sounds => runtime.setExpression({ sounds })}
      />
      {settings.sounds && audioAvailable && (
        <Volume value={settings.volume} onChange={volume => runtime.setExpression({ volume })} />
      )}
      <ToggleRow
        title="Light flashes"
        description="A short flash on bumps, discoveries and arrivals."
        value={settings.lights}
        onChange={lights => runtime.setExpression({ lights })}
      />
      <ToggleRow
        title="Gestures after autonomy"
        description="Nods on arrival, shakes no when it gives up."
        value={settings.gestures}
        onChange={gestures => runtime.setExpression({ gestures })}
      />

      <SectionHeading>Try a sound</SectionHeading>
      <View style={styles.chips}>
        {RECIPE_NAMES.map(recipe => (
          <Chip
            key={recipe}
            label={SOUND_LABELS[recipe]}
            disabled={!audioAvailable}
            accessibilityLabel={`Play ${SOUND_LABELS[recipe]}`}
            onPress={() => runtime.playSound(recipe)}
          />
        ))}
      </View>

      <SectionHeading>Try a gesture</SectionHeading>
      <Small style={styles.lead}>BB-8 moves only when you're not driving and the map shows room around it. Otherwise it only lights up and sounds.</Small>
      <View style={styles.chips}>
        {GESTURE_NAMES.map(name => (
          <Chip
            key={name}
            label={GESTURE_LABELS[name]}
            on={playing === name}
            accessibilityLabel={GESTURE_LABELS[name]}
            accessibilityHint={playing === name ? 'Playing. Tap again to stop it.' : undefined}
            onPress={() => (playing === name ? runtime.cancelGesture() : runtime.playGesture(name))}
          />
        ))}
      </View>
    </ScrollView>
  );
}

/** Volume in tens of percent, with − and + at the end of the row: every step is kept, nothing loud. */
function Volume({ value, onChange }: { value: number; onChange: (volume: number) => void }) {
  const tenths = Math.round(value * 10);
  const step = (by: number) => onChange(Math.min(10, Math.max(0, tenths + by)) / 10);
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Volume"
      accessibilityValue={{ min: 0, max: 100, now: tenths * 10, text: `${tenths * 10} percent` }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={({ nativeEvent }) => step(nativeEvent.actionName === 'increment' ? 1 : -1)}
      style={styles.volume}
    >
      <Body color={colors.textPrimary} style={styles.volumeTitle}>Volume</Body>
      <Step glyph={'−'} disabled={tenths <= 0} onPress={() => step(-1)} />
      <Body color={colors.cream} style={styles.volumeValue}>{tenths * 10}%</Body>
      <Step glyph="+" disabled={tenths >= 10} onPress={() => step(1)} />
    </View>
  );
}

function Step({ glyph, disabled, onPress }: { glyph: string; disabled: boolean; onPress: () => void }) {
  return (
    <Pressable
      importantForAccessibility="no"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.step, pressed && styles.pressed]}
    >
      <Text maxFontSizeMultiplier={maxFontSize.button} style={[styles.stepGlyph, disabled && styles.disabledText]}>{glyph}</Text>
    </Pressable>
  );
}

type ChipProps = {
  label: string;
  onPress: () => void;
  /** Cream while it plays. */
  on?: boolean;
  disabled?: boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
};

/** A quiet try-it button: a soft fill, no outline, 40 dp visible in a 48 dp target. */
function Chip({ label, onPress, on, disabled, accessibilityLabel, accessibilityHint }: ChipProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!disabled, selected: !!on }}
      disabled={disabled}
      onPress={onPress}
      style={styles.chipTarget}
    >
      {({ pressed }) => (
        <View style={[styles.chip, on && styles.chipOn, pressed && !on && styles.pressed]}>
          <Text
            maxFontSizeMultiplier={maxFontSize.button}
            numberOfLines={1}
            style={[type.button, { color: disabled ? colors.textDisabled : on ? colors.onCream : colors.textPrimary }]}
          >
            {label}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

const CHIP = 40;

const styles = StyleSheet.create({
  content: { paddingBottom: space.lg },
  lead: { paddingHorizontal: EDGE, marginBottom: space.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', columnGap: space.sm, paddingHorizontal: EDGE },
  chipTarget: { minHeight: control.height, justifyContent: 'center' },
  chip: {
    height: CHIP, paddingHorizontal: 14, justifyContent: 'center',
    borderRadius: radius.control, backgroundColor: colors.raised,
  },
  chipOn: { backgroundColor: colors.cream },
  pressed: { backgroundColor: colors.raisedHigh },
  volume: {
    flexDirection: 'row', alignItems: 'center', minHeight: control.rowHeight, paddingLeft: EDGE, paddingRight: EDGE - 12,
  },
  volumeTitle: { flex: 1 },
  volumeValue: { width: 52, textAlign: 'center', fontVariant: ['tabular-nums'] },
  step: { width: control.height, height: control.height, alignItems: 'center', justifyContent: 'center', borderRadius: radius.control },
  stepGlyph: { ...type.heading, fontSize: 22, lineHeight: 26, color: colors.textPrimary },
  disabledText: { color: colors.textDisabled },
});
