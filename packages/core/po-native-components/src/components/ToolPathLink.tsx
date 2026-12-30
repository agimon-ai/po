import { useT } from '@agimon-ai/po-core/native';
import { Text, type TextProps } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';

/*
 * The file path in a tool call's header, as a link when something can open it,
 * as the web's ToolPathLink. The host decides whether the path opens and hands
 * the answer down as `onOpen`; without one the path stays plain text, because
 * a link that opens nothing is worse than no link.
 */

export interface ToolPathLinkProps extends Omit<TextProps, 'children' | 'onPress'> {
  path: string;
  /** Opens the file; omitted when nothing installed can show it. */
  onOpen?: () => void;
}

export function ToolPathLink({ path, onOpen, style, ...props }: ToolPathLinkProps) {
  const t = useT();
  return (
    <Text
      numberOfLines={1}
      ellipsizeMode="middle"
      testID="tool-path"
      {...(onOpen === undefined
        ? {}
        : {
            accessibilityRole: 'link' as const,
            accessibilityHint: t('nativeComponents.markdown.openHint', 'open {target}', { target: path }),
            onPress: onOpen,
          })}
      style={[styles.path, onOpen !== undefined && styles.link, style]}
      {...props}
    >
      {path}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  path: {
    flexShrink: 1,
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  link: { textDecorationLine: 'underline' },
}));
