import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** Keeps the tint off the label's edges; nested Text takes no padding. */
const PAD = '\u00A0';

/**
 * An `@scheme:value` reference drawn inline in prose: a short label on a tint that opens what it
 * names. It is Text all the way down, so it wraps with the sentence it sits in; a View, Pressable or
 * icon inside Text does not lay out reliably on both platforms. The full reference stays the
 * accessible name, so a shortened label never hides which file or session it is.
 * ponytail: inline, so its target is the line height rather than 44 points, like any inline link.
 */
export function ReferenceChip({
  label,
  reference,
  onOpen,
  onLongPress,
}: {
  label: string;
  /** The reference as written, with its `@`, for the accessible name. */
  reference: string;
  onOpen: () => void;
  /** The surrounding text's long press, so holding the chip still reaches it. */
  onLongPress?: () => void;
}) {
  return (
    <Text
      accessibilityRole="link"
      accessibilityLabel={reference}
      onPress={onOpen}
      onLongPress={onLongPress}
      style={styles.chip}
    >
      {PAD}
      {label}
      {PAD}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  chip: {
    backgroundColor: theme.colors.panel,
    color: theme.colors.hi,
    fontWeight: theme.fontWeight.medium,
  },
}));
