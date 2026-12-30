import { useT } from '@agimon-ai/po-core/web';
import { Effect } from 'effect';
import { type ComponentProps, useEffect, useMemo, useState } from 'react';

import { cn } from '../lib/cn';
import { splitDisplayPath } from '../lib/displayPath';
import type { GrammarKey } from '../lib/editorLanguage';
import { type HashlineGroup, hashlineGroups, hashlineGroupsKey } from '../lib/hashlineHighlight';
import type { PresentedLine } from '../lib/hashlineView';
import { detectGrammar, highlightToLines, type SyntaxSpan } from '../lib/syntaxHighlight';
import { SyntaxLine } from './SyntaxText';

/**
 * The anchored body shared by hashline results: a file heading per group and
 * a right-aligned line-number gutter. The wire format's `>>` match marker is
 * for agents; when context rows sit beside matches, a match row instead gets
 * an accent bar, a bold line number and a screen-reader label, and a body of
 * matches only renders plain. The gutter width is a style, not a class,
 * because it follows the widest number.
 *
 * The anchored lines are coloured with the editor's grammars when the body
 * names a file, or when `path` names one for a result that does not. Colour
 * arrives a frame or two late and never blocks the text: an unhighlighted body
 * is the same body without the colours.
 */
export interface HashlineLinesProps extends ComponentProps<'div'> {
  lines: readonly PresentedLine[];
  /** Width of the line-number column, in characters, from `hashlineBody`. */
  gutter: number;
  /** The file a body of bare anchored lines came from, for highlighting. */
  path?: string | undefined;
  /** The grammar for runs no file heading names, such as a fence's declared language. */
  grammar?: GrammarKey | undefined;
}

const NO_SPANS: ReadonlyMap<number, readonly SyntaxSpan[]> = new Map();

/**
 * Spans per presented-line index, once every file's run has parsed. The result
 * is stored with the body it belongs to, so a body that has changed since
 * reads as plain rather than wearing the previous body's colours.
 */
function useHashlineSpans(
  groups: readonly HashlineGroup[],
  fallback: GrammarKey | undefined,
): ReadonlyMap<number, readonly SyntaxSpan[]> {
  const key = `${fallback ?? ''}\n${hashlineGroupsKey(groups)}`;
  const [done, setDone] = useState<{ key: string; spans: ReadonlyMap<number, readonly SyntaxSpan[]> } | undefined>(
    undefined,
  );

  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const next = new Map<number, readonly SyntaxSpan[]>();
    // One state write for the whole body, so a many-file grep result does not
    // repaint once per file. A grammar that fails to load leaves its run plain.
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
    // The groups are rebuilt every render; their key is what actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return done?.key === key ? done.spans : NO_SPANS;
}

export function HashlineLines({ className, lines, gutter, path, grammar, ...props }: HashlineLinesProps) {
  const t = useT();
  const groups = useMemo(() => hashlineGroups(lines, path), [lines, path]);
  const spans = useHashlineSpans(groups, grammar);
  // Matches only stand out when context rows exist to stand out from.
  const hasContrast = lines.some((line) => line.type === 'tagged' && line.value.marker === 'context');
  // Bound to a name rather than written inline: this file ships as a scaffold
  // template too, and an inline style object opens with the same two braces
  // Liquid reads as an output tag, which fails to render.
  const gutterStyle = { width: `${gutter}ch` };
  return (
    <div data-slot="hashline-lines" className={cn('flex flex-col font-mono', className)} {...props}>
      {lines.map((line, index) => {
        if (line.type === 'file') {
          const { folder, name } = splitDisplayPath(line.path);
          return (
            <span key={index} title={line.path} className="mt-1 flex min-w-0 text-po-faint first:mt-0">
              {folder.length > 0 ? <span className="min-w-0 shrink truncate">{folder}</span> : null}
              <span className="max-w-full shrink-0 truncate">{name}</span>
            </span>
          );
        }
        if (line.type === 'plain') {
          return (
            <span key={index} className="whitespace-pre-wrap break-words text-po-dim">
              {line.text}
            </span>
          );
        }
        const { value } = line;
        const match = hasContrast && value.marker === 'match';
        return (
          <span
            key={index}
            data-match={match ? 'true' : undefined}
            className={cn(
              'flex gap-2',
              hasContrast && 'border-l-2 pl-1.5',
              hasContrast && (match ? 'border-po-blue' : 'border-transparent'),
            )}
          >
            <span
              className={cn('shrink-0 text-right', match ? 'font-semibold text-po-hi' : 'text-po-faint')}
              style={gutterStyle}
            >
              {match ? <span className="sr-only">{t('webComponents.hashline.match', 'match')} </span> : null}
              {value.line}
            </span>
            <SyntaxLine
              spans={spans.get(index)}
              text={value.content}
              className={`min-w-0 whitespace-pre-wrap break-words ${match ? 'text-po-hi' : 'text-po-text'}`}
            />
          </span>
        );
      })}
    </div>
  );
}
