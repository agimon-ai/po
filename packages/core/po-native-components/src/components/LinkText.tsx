import { Fragment, useMemo } from 'react';
import { Linking, type StyleProp, Text, type TextStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { splitWebLinks } from '../lib/markdown';
import type { ReferenceRenderer } from './Markdown';

/*
 * Plain text whose bare http(s) addresses open in the system browser, for text
 * that is not Markdown: what the person typed, a notice. The web's notices
 * link the same way. `@scheme:value` references draw through `renderReference`,
 * as Markdown's do, and stay text without it.
 */

export interface LinkTextProps {
  text: string;
  style?: StyleProp<TextStyle>;
  /** Given to each link too, so holding a link still reaches the surrounding long press. */
  onLongPress?: () => void;
  renderReference?: ReferenceRenderer;
}

export function LinkText({ text, style, onLongPress, renderReference }: LinkTextProps) {
  const parts = useMemo(() => splitWebLinks(text), [text]);
  return (
    <Text style={style}>
      {parts.map((part, index) =>
        part.reference !== undefined ? (
          <Fragment key={index}>{renderReference?.(part.reference, { onLongPress }) ?? part.text}</Fragment>
        ) : part.href === undefined ? (
          part.text
        ) : (
          <Text
            key={index}
            accessibilityRole="link"
            onPress={() => {
              // A link the system cannot open stays text, as Markdown's links do; there is no one to tell.
              Linking.openURL(part.href!).catch(() => undefined);
            }}
            onLongPress={onLongPress}
            style={styles.link}
          >
            {part.text}
          </Text>
        ),
      )}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  link: { color: theme.colors.blue, textDecorationLine: 'underline' },
}));
