import { useT } from '@agimon-ai/po-core/native';
import {
  detectGrammar,
  type GrammarKey,
  hashlineGroups,
  hashlineGroupsKey,
  highlightToLines,
  type PresentedLine,
  type SyntaxSpan,
} from '@agimon-ai/po-web-components/text';
import { Effect } from 'effect';
import { useEffect, useMemo, useState } from 'react';
import { Text, View, type ViewProps } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { READING } from '../lib/reading';
import { useReadingPage } from '../lib/useReadingPage';
import { ShowMore } from './ShowMore';
import { SyntaxLine } from './SyntaxLine';

/*
 * The anchored body shared by hashline results, as the web's HashlineLines: a
 * file heading per group and a right-aligned line-number gutter. The wire
 * format's `>>` marker is for agents; when context rows sit beside matches, a
 * match row gets an accent bar, a bold line number and an accessibility label
 * instead. Mono type makes a padded number the gutter, so the column needs no
 * measuring.
 *
 * The anchored lines are coloured with the web's grammars and palette when the
 * body names a file, or when `path` names one. Colour arrives late and never
 * blocks the text: an unhighlighted body is the same body without the colours.
 */

export interface HashlineLinesProps extends Omit<ViewProps, 'children'> {
  lines: readonly PresentedLine[];
  /** Width of the line-number column, in characters, from `hashlineBody`. */
  gutter: number;
  /** The file a body of bare anchored lines came from, for highlighting. */
  path?: string | undefined;
  /** The grammar for runs no file heading names, such as a fence's declared language. */
  grammar?: GrammarKey | undefined;
  /** Initial reveal pages, useful for a reader restored to a known position. */
  initialPage?: number;
}

const NO_SPANS: ReadonlyMap<number, readonly SyntaxSpan[]> = new Map();

/** Spans per presented-line index, kept with the body they belong to, as the web's hook. */
function useHashlineSpans(lines: readonly PresentedLine[], path: string | undefined, fallback: GrammarKey | undefined) {
  const groups = useMemo(() => hashlineGroups(lines, path), [lines, path]);
  const key = `${fallback ?? ''}\n${hashlineGroupsKey(groups)}`;
  const [done, setDone] = useState<{ key: string; spans: ReadonlyMap<number, readonly SyntaxSpan[]> }>();

  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const next = new Map<number, readonly SyntaxSpan[]>();
    // A grammar that fails to load leaves its run plain: colour is decoration.
    void Effect.runPromise(
      Effect.forEach(
        groups,
        (group) =>
          Effect.tryPromise(async () => {
            const grammar =
              group.path !== undefined
                ? detectGrammar({ path: group.path, text: group.text })
                : (fallback ?? detectGrammar({ text: group.text }));
            if (grammar === undefined) return;
            const highlighted = await highlightToLines(group.text, grammar, controller.signal);
            if (highlighted === undefined) return;
            for (const [offset, index] of group.indices.entries()) {
              const line = highlighted[offset];
              if (line !== undefined) next.set(index, line);
            }
          }).pipe(Effect.ignore),
        { concurrency: 'unbounded' },
      ),
    ).then(() => {
      if (live && next.size > 0) setDone({ key, spans: next });
    });
    return () => {
      live = false;
      controller.abort();
    };
    // The groups are rebuilt with the lines; their key is what actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return done?.key === key ? done.spans : NO_SPANS;
}

export function HashlineLines({ lines, gutter, path, grammar, initialPage = 1, style, ...props }: HashlineLinesProps) {
  const t = useT();
  // Whole anchored lines retain their exact content and line numbers, even above 640 characters.
  const { page, reveal } = useReadingPage(
    `${path ?? ''}\n${lines.map((line) => JSON.stringify(line)).join('\n')}`,
    initialPage,
  );
  const visible = useMemo(
    () => lines.slice(0, READING.hashlines * Math.max(initialPage, page)),
    [lines, initialPage, page],
  );
  const spans = useHashlineSpans(visible, path, grammar);
  // Over every line, not the revealed page, so paging never flips the styling.
  const hasContrast = lines.some((line) => line.type === 'tagged' && line.value.marker === 'context');
  const matchLabel = t('nativeComponents.hashline.match', 'match');
  return (
    <View style={style} {...props}>
      {visible.map((line, index) => {
        if (line.type === 'file') {
          return (
            <Text key={index} numberOfLines={1} style={[styles.mono, styles.faint, index > 0 && styles.fileGap]}>
              {line.path}
            </Text>
          );
        }
        if (line.type === 'plain') {
          return (
            <Text key={index} selectable style={[styles.mono, styles.dim]}>
              {line.text}
            </Text>
          );
        }
        const { value } = line;
        const match = hasContrast && value.marker === 'match';
        return (
          <View key={index} style={[styles.row, hasContrast && styles.bar, match && styles.matchBar]}>
            <Text
              style={[styles.mono, match ? styles.matchGutter : styles.faint]}
              accessibilityLabel={match ? `${matchLabel} ${value.line}` : undefined}
            >
              {String(value.line).padStart(gutter)}
            </Text>
            <SyntaxLine
              selectable
              spans={spans.get(index)}
              text={value.content}
              style={[styles.mono, styles.content, match ? styles.hi : styles.text]}
            />
          </View>
        );
      })}
      {visible.length < lines.length ? (
        <ShowMore
          label={t('nativeComponents.hashline.showMore', 'Show more lines')}
          summary={t('nativeComponents.hashline.summary', '{shown} of {total} lines', {
            shown: visible.length,
            total: lines.length,
          })}
          onPress={reveal}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: 'row', gap: theme.spacing(2) },
  fileGap: { marginTop: theme.spacing(1) },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  content: { flex: 1, minWidth: 0 },
  bar: { borderLeftWidth: 2, borderLeftColor: 'transparent', paddingLeft: theme.spacing(1.5) },
  matchBar: { borderLeftColor: theme.colors.blue },
  matchGutter: { color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
  faint: { color: theme.colors.faint },
  dim: { color: theme.colors.dim },
  text: { color: theme.colors.text },
  hi: { color: theme.colors.hi },
}));
