import { StatusBar } from 'expo-status-bar';
import { AppShell } from './src/ui/AppShell';
import { RuntimeProvider } from './src/ui/hooks/useRuntime';

export default function App() {
  return (
    <RuntimeProvider>
      <StatusBar style="light" />
      <AppShell />
    </RuntimeProvider>
  );
}
