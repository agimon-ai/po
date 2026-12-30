import { detectGrammar, highlightToLines, type SyntaxSpan } from '@agimon-ai/po-web-components/text';
import { useEffect, useState } from 'react';
import { Text, type TextProps } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/*
 * Read-only code with the editor's colours, as the web's SyntaxText: the same
 * lezer grammars through `@agimon-ai/po-web-components/text`, and the web's
 * `PO_SYNTAX_STYLES` palette on the native theme. Highlighting is async, so the
 * plain text shows first and a result that never highlights stays plain.
 */

/**
 * Colours `text` as lines of spans, or undefined while loading and for text with
 * no grammar. Pass a whole block, not one line: a line is not a parse unit.
 */
export function useSyntaxLines(text: string, query: { path?: string | undefined } = {}) {
  const grammar = detectGrammar({ path: query.path, text });
  const signature = `${grammar ?? ''}\u0000${text}`;
  const [done, setDone] = useState<{ signature: string; lines: readonly (readonly SyntaxSpan[])[] }>();

  useEffect(() => {
    if (grammar === undefined) return;
    let live = true;
    const controller = new AbortController();
    void highlightToLines(text, grammar, controller.signal).then(
      (lines) => {
        if (live && lines !== undefined) setDone({ signature, lines });
      },
      // A grammar that fails to load leaves the plain text in place: colour is decoration.
      () => undefined,
    );
    return () => {
      live = false;
      controller.abort();
    };
  }, [text, grammar, signature]);

  return done?.signature === signature ? done.lines : undefined;
}

export interface SyntaxLineProps extends Omit<TextProps, 'children'> {
  /** The line's spans from `useSyntaxLines`, or undefined to show `text` plain. */
  spans?: readonly SyntaxSpan[] | undefined;
  text: string;
}

/** One line: coloured when its spans are in, the plain text until then. */
export function SyntaxLine({ spans, text, ...props }: SyntaxLineProps) {
  return (
    <Text {...props}>
      {spans?.map((span, index) => (
        <Text key={index} style={span.token === undefined ? undefined : syntax[span.token]}>
          {span.text}
        </Text>
      )) ?? text}
    </Text>
  );
}

/** The web's `PO_SYNTAX_STYLES`, on the native theme's colours. */
const syntax = StyleSheet.create((theme) => ({
  comment: { color: theme.colors.faint, fontStyle: 'italic' },
  keyword: { color: theme.colors.magenta },
  constant: { color: theme.colors.violet },
  literal: { color: theme.colors.orange },
  string: { color: theme.colors.green },
  regexp: { color: theme.colors.teal },
  operator: { color: theme.colors.blue },
  punctuation: { color: theme.colors.dim },
  variable: { color: theme.colors.text },
  property: { color: theme.colors.cyan },
  callable: { color: theme.colors.blue },
  type: { color: theme.colors.yellow },
  tag: { color: theme.colors.red },
  attribute: { color: theme.colors.yellow },
  meta: { color: theme.colors.faint },
  heading: { color: theme.colors.hi, fontWeight: 'bold' },
  link: { color: theme.colors.cyan, textDecorationLine: 'underline' },
  emphasis: { fontStyle: 'italic' },
  strong: { fontWeight: 'bold' },
  strikethrough: { textDecorationLine: 'line-through' },
  invalid: { color: theme.colors.red },
}));
