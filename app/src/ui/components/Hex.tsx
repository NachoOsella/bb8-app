import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';

type Props = {
  /** From the top corner to the bottom one. */
  size: number;
  /** Opaque: each hexagon is three overlapping bars. */
  fill: string;
  stroke?: string;
  strokeWidth?: number;
  children?: ReactNode;
};

/** A hexagon standing on a corner, made of plain Views so that it costs no canvas. */
export function Hex({ size, fill, stroke, strokeWidth = 1.5, children }: Props) {
  // A side moves in by the stroke when the corners move in by 2/√3 of it.
  const inner = stroke ? size - strokeWidth * 2.31 : size;
  return (
    <View style={[styles.box, { width: size, height: size }]}>
      {stroke && <Bars size={size} color={stroke} />}
      <Bars size={inner} color={fill} />
      {children}
    </View>
  );
}

function Bars({ size, color }: { size: number; color: string }) {
  const width = size * Math.sqrt(3) / 2;
  const height = size / 2;
  return ['0deg', '60deg', '120deg'].map(rotate => (
    <View
      key={rotate}
      style={[styles.bar, {
        width, height, marginLeft: -width / 2, marginTop: -height / 2, backgroundColor: color, transform: [{ rotate }],
      }]}
    />
  ));
}

const styles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center' },
  bar: { position: 'absolute', left: '50%', top: '50%' },
});
