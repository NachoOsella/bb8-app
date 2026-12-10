import type { ReactNode } from 'react';
import { Pressable, StyleSheet, type PressableProps } from 'react-native';
import { colors } from '../theme';
import { Hex } from './Hex';

type Props = Omit<PressableProps, 'style' | 'children'> & {
  size: number;
  fill: string;
  pressedFill: string;
  stroke: string;
  children: ReactNode;
};

export function HexButton({ size, fill, pressedFill, stroke, children, ...pressable }: Props) {
  return (
    <Pressable accessibilityRole="button" {...pressable} style={[styles.button, { width: size, height: size }]}>
      {({ pressed }) => (
        <Hex size={size} fill={colors.space} stroke={colors.line} strokeWidth={1}>
          <Hex size={size * (pressed ? 0.84 : 0.88)} fill={pressed ? pressedFill : fill} stroke={stroke} strokeWidth={2}>
            {children}
          </Hex>
        </Hex>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { alignItems: 'center', justifyContent: 'center' },
});
