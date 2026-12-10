import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { AppShell } from './src/ui/AppShell';
import { RuntimeProvider } from './src/ui/hooks/useRuntime';

export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <RuntimeProvider>
        <StatusBar style="dark" />
        <AppShell />
      </RuntimeProvider>
    </GestureHandlerRootView>
  );
}
