import { StyleSheet } from 'react-native';
import { EDGE, space } from '../theme';
import { Heading } from './Type';

/**
 * Names a group of rows in a sheet: 24 dp above, 8 below, sentence case, no eyebrow or numbering.
 * `first` drops the space above, for the group right under the sheet's header.
 */
export function SectionHeading({ children, first }: { children: string; first?: boolean }) {
  return <Heading style={[styles.heading, first && styles.first]}>{children}</Heading>;
}

const styles = StyleSheet.create({
  heading: { paddingHorizontal: EDGE, marginTop: space.lg, marginBottom: space.sm },
  first: { marginTop: space.md },
});
