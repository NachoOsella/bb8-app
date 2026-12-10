import { useFonts } from 'expo-font';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { AppShell } from './src/ui/AppShell';
import { RuntimeProvider } from './src/ui/hooks/useRuntime';
import { colors, fonts } from './src/ui/theme';

export default function App() {
  const [loaded, error] = useFonts({
    [fonts.regular]: require('./assets/fonts/Exo2_400Regular.ttf'),
    [fonts.medium]: require('./assets/fonts/Exo2_500Medium.ttf'),
    [fonts.bold]: require('./assets/fonts/Exo2_600SemiBold.ttf'),
  });

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.space }}>
      <StatusBar style="light" />
      {/* Without its fonts the app still drives, in the system's. */}
      {(loaded || error) && <RuntimeProvider><AppShell /></RuntimeProvider>}
    </GestureHandlerRootView>
  );
}
