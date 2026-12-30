import { Children, type ReactNode } from 'react';
import { type StyleProp, Text, type TextStyle } from 'react-native';

/**
 * React Native renders a string only inside <Text>, and a View passes no text
 * style down. A component that accepts loose children wraps each bare string
 * or number in a Text carrying its own type style, and leaves elements alone.
 */
export function wrapText(children: ReactNode, style: StyleProp<TextStyle>): ReactNode {
  return Children.map(children, (child) =>
    typeof child === 'string' || typeof child === 'number' ? <Text style={style}>{child}</Text> : child,
  );
}
