import type { ReactNode } from 'react';
import { Pressable, StyleSheet, type PressableProps } from 'react-native';

type Props = Omit<PressableProps, 'style' | 'children'> & {
  size: number;
  color: string;
  pressedColor: string;
  children: ReactNode;
};

export function Disc({ size, color, pressedColor, children, ...pressable }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      {...pressable}
      style={({ pressed }) => [
        styles.disc,
        { width: size, height: size, borderRadius: size / 2, backgroundColor: pressed ? pressedColor : color },
      ]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  disc: { alignItems: 'center', justifyContent: 'center' },
});
