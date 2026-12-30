import type { FileLinkSource, SlotDeclaration, TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';

import type { FilesItemView } from '../../../../../../types/webFiles';
import { fileTab } from '../../_components/FilePanel';
import { cachedFileProbe, fileProbeVersion, subscribeFileProbes } from '../../_lib/filesApi';
import { files } from '../../_lib/filesStore';
import { filePreviewTab } from '../_components/FilePreviewPanel';

/**
 * The files a message names, as links into the same tab the activity dock
 * opens.
 *
 * Only files this session recorded a change to are claimed. A message quotes a
 * great deal that is shaped like nothing in particular, class names and globs
 * and flags among it, and guessing at what is a path produces links that open
 * an error. The recorded set is the one thing the page knows for certain, and
 * it is also the set a reader is most likely to want open.
 *
 * Past that set, a bare file name resolves when exactly one recorded file
 * carries it, and a relative path resolves once a cached one-byte read of the
 * host's file route says it exists. Until that read settles, and whenever it
 * is refused, the reference stays plain text.
 */

/** A reference the way a message writes one: 'src/app.ts:42' or 'src/app.ts:42:9'. */
const LINE_SUFFIX = /:\d+(?::\d+)?$/;

/** Shaped like a relative path: no spaces, a separator or an extension, nothing flag-like. */
const PROBEABLE = /^(?![-/~])(?!.*(?:^|\/)\.\.(?:\/|$))[^\s:*?"<>|]+$/u;

type Reveal = NonNullable<TransientTab['reveal']>;

/** Splits 'src/app.ts:42:9' into the path and the 1-based position it names. */
export function splitLineReference(reference: string): { path: string; reveal?: Reveal } {
  const trimmed = reference.trim();
  const suffix = LINE_SUFFIX.exec(trimmed);
  if (suffix === null) return { path: trimmed };
  const [line, column] = suffix[0].slice(1).split(':').map(Number);
  const path = trimmed.slice(0, suffix.index);
  if (line === undefined || line < 1) return { path };
  return { path, reveal: column !== undefined && column > 0 ? { line, column } : { line } };
}

function withReveal(tab: TransientTab | undefined, reveal: Reveal | undefined): TransientTab | undefined {
  return tab === undefined || reveal === undefined ? tab : { ...tab, reveal };
}

const OWNED_REFERENCE = /^@?(?:artifact|space):|^temporary:/u;

// Author is optional and contributes this action through composition, not an import.
const authorOpenSourceSlot: SlotDeclaration<{
  createCanvasTab?: (
    input: { sessionId: string; path: string; reveal?: Reveal },
    slotData: WebPluginSlotProps['slotData'],
  ) => TransientTab | undefined;
}> = { slot: 'author.open-source' };

/** Author's canvas for the file, built at the revealed line: its panel reads reveal at creation, not from the tab. */
function canvasTab(sessionId: string | null, path: string, slotData?: WebPluginSlotProps['slotData'], reveal?: Reveal) {
  if (sessionId === null || slotData === undefined) return undefined;
  return slotData(authorOpenSourceSlot)[0]?.data.createCanvasTab?.(
    { sessionId, path, ...(reveal === undefined ? {} : { reveal }) },
    slotData,
  );
}

function itemsFor(sessionId: string | null): readonly FilesItemView[] {
  return files.select(files.store.state, sessionId).items;
}

function match(sessionId: string | null, path: string): FilesItemView | undefined {
  const items = itemsFor(sessionId);
  const exact = items.find((item) => item.relPath === path || item.path === path);
  if (exact !== undefined || path.includes('/')) return exact;
  // A bare name stands for a recorded file only when no other one shares it.
  const named = items.filter((item) => item.relPath.split('/').at(-1) === path);
  return named.length === 1 ? named[0] : undefined;
}

function probedExists(sessionId: string | null, path: string): boolean {
  if (sessionId === null || !PROBEABLE.test(path) || !/[./]/u.test(path)) return false;
  return cachedFileProbe(sessionId, path) === 'exists';
}

export const fileLinks: FileLinkSource = {
  subscribe(listener: () => void) {
    const subscription = files.store.subscribe(listener);
    const unsubscribeProbes = subscribeFileProbes(listener);
    return () => {
      subscription.unsubscribe();
      unsubscribeProbes();
    };
  },
  // The paths themselves, not their count: a file that leaves the list while
  // another arrives changes what resolves without changing how many do.
  // Settled probes count too, so a path that just proved to exist re-resolves.
  fingerprint: (sessionId) =>
    `${itemsFor(sessionId)
      .map((item) => item.relPath)
      .join('\n')}\n#${sessionId === null ? 0 : fileProbeVersion(sessionId)}`,
  resolve(sessionId, path, slotData) {
    const { path: candidate, reveal } = splitLineReference(path);
    if (candidate === '' || OWNED_REFERENCE.test(candidate)) return undefined;
    const item = match(sessionId, candidate);
    if (item !== undefined)
      return withReveal(
        canvasTab(sessionId, item.relPath, slotData, reveal) ?? fileTab(item.path, item.relPath),
        reveal,
      );
    if (!probedExists(sessionId, candidate)) return undefined;
    return withReveal(canvasTab(sessionId, candidate, slotData, reveal) ?? filePreviewTab(candidate, reveal), reveal);
  },
  // A tool argument already names a file. Unchanged files fall back to a read-only preview.
  openPath(sessionId, path, slotData) {
    const candidate = path.trim();
    if (candidate === '' || OWNED_REFERENCE.test(candidate)) return undefined;
    const item = match(sessionId, candidate.replace(LINE_SUFFIX, ''));
    return (
      canvasTab(sessionId, item?.relPath ?? candidate, slotData) ??
      (item === undefined ? filePreviewTab(candidate) : fileTab(item.path, item.relPath))
    );
  },
};
