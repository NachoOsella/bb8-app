import { useEffect, useRef, type ReactNode } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';
import { BackButton, CloseButton, TopBar } from '../components/TopBar';
import { DiagnosticsBody, DiagnosticsSubtitle } from './Diagnostics';
import { MapBody, MapSubtitle } from './Map';
import { PersonalityBody, PersonalitySubtitle } from './Personality';
import { RoomsBody, RoomsSubtitle } from './Rooms';
import { SessionsBody, SessionsSubtitle } from './Sessions';
import { useInnerBack } from './innerBack';
import { SetupBody, SetupSubtitle } from './Setup';

export type SheetName = 'sessions' | 'setup' | 'diagnostics' | 'map' | 'rooms' | 'personality';

type SheetProps = { onOpen: (sheet: SheetName) => void; onClose: () => void };
type Contents = { title: string; subtitle: ReactNode; body: (props: SheetProps) => ReactNode };

const SHEETS: Record<SheetName, Contents> = {
  sessions: { title: 'Stats', subtitle: <SessionsSubtitle />, body: () => <SessionsBody /> },
  // The Menu. Its key stays 'setup' so screens and the preview keep working.
  setup: {
    title: 'Menu',
    subtitle: <SetupSubtitle />,
    body: ({ onOpen, onClose }) => <SetupBody onOpen={onOpen} onClose={onClose} />,
  },
  diagnostics: { title: 'Diagnostics', subtitle: <DiagnosticsSubtitle />, body: () => <DiagnosticsBody /> },
  map: { title: 'Map', subtitle: <MapSubtitle />, body: ({ onOpen }) => <MapBody onOpenRooms={() => onOpen('rooms')} /> },
  personality: { title: 'Personality', subtitle: <PersonalitySubtitle />, body: () => <PersonalityBody /> },
  rooms: { title: 'Rooms', subtitle: <RoomsSubtitle />, body: ({ onOpen }) => <RoomsBody onBack={() => onOpen('map')} /> },
};

/**
 * The sheet a Back goes to (ia.md §4): Rooms to the Map, Personality, Stats and Diagnostics to
 * the Menu ('setup'). A sheet with none closes. Back and Android's Back both go up one level.
 */
export const PARENT: Readonly<Record<SheetName, SheetName | null>> = {
  map: null, rooms: 'map', setup: null, personality: 'setup', sessions: 'setup', diagnostics: 'setup',
};

/**
 * Sheets that need the robot: they close when the connection ends. The Menu is not one: without a
 * robot it keeps only Stats and Diagnostics, so Personality falls back to it.
 */
export const ROBOT_ONLY: ReadonlySet<SheetName> = new Set(['map', 'rooms', 'personality']);

/** The sheet to show: this one, or without a robot its nearest ancestor that does not need one. */
export function survivingSheet(sheet: SheetName | null, ready: boolean): SheetName | null {
  let shown = sheet;
  while (shown && !ready && ROBOT_ONLY.has(shown)) shown = PARENT[shown];
  return shown;
}

type HeaderProps = {
  sheet: SheetName;
  /** Up one level: to the parent sheet, or closed. Android's Back does the same. */
  onBack: () => void;
  onClose: () => void;
  gamepad?: ReactNode;
};

/**
 * A TopBar for a sheet: its title and subtitle, and `×` for a top sheet or `‹ Parent` for a child.
 * When the body has opened a level of its own (a session in Stats), Back leaves that first.
 */
export function SheetHeader({ sheet, onBack, onClose, gamepad }: HeaderProps) {
  const { title, subtitle } = SHEETS[sheet];
  const parent = PARENT[sheet];
  const inner = useInnerBack();
  const back = useRef(onBack);
  back.current = inner ? inner.onBack : onBack;

  // Registered once, while the sheet is open, and never again: React Native asks the newest handler
  // first, so a panel inside the body that registers later (Map options) always closes before the sheet.
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      back.current();
      return true;
    });
    return () => listener.remove();
  }, []);

  return (
    <TopBar
      title={title}
      subtitle={inner ? undefined : subtitle}
      gamepad={gamepad}
      trailing={inner ? <BackButton to={inner.to} onPress={inner.onBack} />
        : parent ? <BackButton to={SHEETS[parent].title} onPress={onBack} />
          : <CloseButton title={title} onPress={onClose} />}
    />
  );
}

/** Takes the place of a Faceplate's middle. */
export function SheetBody({ sheet, onOpen, onClose }: { sheet: SheetName } & SheetProps) {
  return <View style={styles.body}>{SHEETS[sheet].body({ onOpen, onClose })}</View>;
}

const styles = StyleSheet.create({
  body: { flex: 1 },
});
