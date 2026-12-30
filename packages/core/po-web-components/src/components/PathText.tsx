import { useT } from '@agimon-ai/po-core/web';
import type { ReactNode } from 'react';

import type { FileLinkHandler } from './Markdown';

/**
 * An absolute file path with an extension, not glued to a word, a URL or
 * another path. ponytail: POSIX paths without spaces only; quote-aware
 * matching is the upgrade when a tool prints paths with spaces.
 */
const ABSOLUTE_PATH = /(?<![\w./:~-])\/(?:[^\s"'`<>()[\]{}/]+\/)*[^\s"'`<>()[\]{}/]+\.[A-Za-z\d]+(?![\w/])/gu;

export interface PathTextProps {
  text: string;
  /** The host's file opener, called with each path as an explicit reference; a path it declines stays text. */
  onFileLink?: FileLinkHandler;
}

/**
 * Plain tool output with the absolute file paths in it turned into links, so
 * a tool that reports where it saved something lets the reader open it.
 * Whether a path opens is the host's answer, the same one Markdown asks.
 */
export function PathText({ text, onFileLink }: PathTextProps) {
  const t = useT();
  if (onFileLink === undefined) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(ABSOLUTE_PATH)) {
    const open = onFileLink(match[0], true);
    if (open === undefined) continue;
    parts.push(
      text.slice(last, match.index),
      <button
        key={match.index}
        type="button"
        data-testid="path-text-link"
        title={t('webComponents.fileLink.open', 'open {path}', { path: match[0] })}
        onClick={open}
        className="cursor-pointer break-all text-left text-po-blue underline decoration-po-blue/50 hover:text-po-hi"
      >
        {match[0]}
      </button>,
    );
    last = match.index + match[0].length;
  }
  if (last === 0) return text;
  parts.push(text.slice(last));
  return <>{parts}</>;
}
