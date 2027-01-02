import type { ArtifactItem, ArtifactScope, ArtifactSnapshot } from '../../../../../types/artifacts';
import type { ArtifactPreviewState } from './artifactPreviewState';

/** A snapshot as the client keeps it: a failure is classified, and the server's words never reach the screen. */
export type ArtifactView = Omit<ArtifactSnapshot, 'error'> & { errorState?: ArtifactPreviewState };

/** What the person has seen: New (never opened), Edited (changed since opened), or Viewed. */
export type ArtifactStatus = 'new' | 'edited' | 'viewed';
/** The last move's outcome, shown in the list and the open preview until dismissed or the next move. */
export interface ArtifactMoveNotice {
  path: string;
  /** The destination's display name. */
  space: string;
  /** `@space:<id>/<path>`, which the Space page opens. */
  reference: string;
  partial: boolean;
}

/** One session's seen record in this browser. */
export interface ArtifactSeenRecord {
  /** Newest server mtime when this browser first saw the session; older unopened files count as seen. */
  baseline: number;
  /** The mtime each file had when the person last opened it. */
  seen: Readonly<Record<string, number>>;
}

export function artifactStatus(item: ArtifactItem, record: ArtifactSeenRecord | undefined): ArtifactStatus {
  // A blank file has nothing to look at yet; it turns New once something is written.
  if (record === undefined || item.size === 0) return 'viewed';
  const seen = record.seen[item.path];
  if (seen !== undefined) return item.modifiedAt > seen ? 'edited' : 'viewed';
  return item.modifiedAt > record.baseline ? 'new' : 'viewed';
}

/** The locations the session's Artifacts face browses. */
export type ArtifactLocation = ArtifactScope;

/** Where the phone's one tree keeps linked files: one folder per child session inside it. */
export const LINKED_FOLDER = 'Linked/';

/**
 * A linked listing as the person reads it: each child session's files under a folder named for that session.
 * `wirePath` gives back the `<child id>/...` path the server reads. `prefix` nests them, such as `Linked/`.
 */
export function linkedFiles(
  snapshot: Pick<ArtifactSnapshot, 'items' | 'linked'> | undefined,
  prefix = '',
): { items: ArtifactItem[]; wirePath(path: string): string | undefined } {
  const folders = new Map<string, string>();
  const taken = new Set<string>();
  for (const child of snapshot?.linked ?? []) {
    // A session name is free text: a slash would read as a nested folder, and dots as a parent.
    const name = child.name.replace(/[/\\]+/gu, ' ').trim();
    const base = `${name === '' || /^\.+$/u.test(name) ? child.id : name}${child.removedAt === undefined ? '' : ' (removed)'}`;
    let folder = base;
    for (let copy = 2; taken.has(folder); copy += 1) folder = `${base} ${copy}`;
    taken.add(folder);
    folders.set(child.id, folder);
  }
  const wire = new Map<string, string>();
  const items = (snapshot?.items ?? []).flatMap((item) => {
    const slash = item.path.indexOf('/');
    const folder = slash < 1 ? undefined : folders.get(item.path.slice(0, slash));
    if (folder === undefined) return [];
    const path = `${prefix}${folder}${item.path.slice(slash)}`;
    wire.set(path, item.path);
    return [{ ...item, path }];
  });
  return { items, wirePath: (path) => wire.get(path) };
}

export function sortedArtifacts(items: readonly ArtifactItem[]): ArtifactItem[] {
  return [...items].sort(
    (left, right) =>
      right.modifiedAt - left.modifiedAt || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
  );
}

/** `artifact:<path>` is the session's own folder. Space references (and older `artifact:host/`) belong to po-space. */
export function parseArtifactReference(reference: string): { scope: 'artifacts'; path: string } | undefined {
  if (!reference.startsWith('artifact:')) return undefined;
  const path = reference.slice('artifact:'.length);
  return path === '' || path.startsWith('host/') ? undefined : { scope: 'artifacts', path };
}

export function artifactReference(path: string): string {
  return `artifact:${path}`;
}

/** The listed files a scope reads from; temporary files are fetched on demand and never listed here. */
export function scopedItems(snapshot: ArtifactSnapshot, scope: ArtifactScope): readonly ArtifactItem[] {
  return scope === 'artifacts' ? snapshot.items : [];
}

/** The spaces a session file can move to; empty while po-space is not installed. */
export function moveTargets(snapshot: ArtifactSnapshot): readonly { id: string; label: string }[] {
  return snapshot.spaces ?? [];
}

export function artifactTabId(sessionId: string, path: string): string {
  return `artifact:${encodeURIComponent(sessionId)}:${encodeURIComponent(path)}`;
}

/** A malformed channel frame must not replace the current session's known inventory. */
export function parseArtifactSnapshot(input: unknown): ArtifactView | null {
  if (typeof input !== 'object' || input === null || !('items' in input) || !Array.isArray(input.items)) return null;
  if ('error' in input && input.error !== undefined && typeof input.error !== 'string') return null;
  const items = parseArtifactItems(input.items);
  const spaces = 'spaces' in input && input.spaces !== undefined ? parseSpaces(input.spaces) : undefined;
  const linked = 'linked' in input && input.linked !== undefined ? parseLinked(input.linked) : undefined;
  if (items === null || spaces === null || linked === null) return null;
  return {
    items,
    ...(spaces === undefined ? {} : { spaces }),
    ...(linked === undefined ? {} : { linked }),
    ...('temporaryRoot' in input && typeof input.temporaryRoot === 'string'
      ? { temporaryRoot: input.temporaryRoot }
      : {}),
    ...('truncated' in input && input.truncated === true ? { truncated: true as const } : {}),
    // The server's error can name local paths; only the fact that the read failed crosses over.
    ...('error' in input && typeof input.error === 'string' ? { errorState: 'failed' as const } : {}),
  };
}

function parseLinked(input: unknown): NonNullable<ArtifactSnapshot['linked']> | null {
  if (!Array.isArray(input)) return null;
  const linked: NonNullable<ArtifactSnapshot['linked']> = [];
  for (const child of input) {
    if (
      typeof child !== 'object' ||
      child === null ||
      typeof child.id !== 'string' ||
      typeof child.name !== 'string' ||
      (child.removedAt !== undefined && typeof child.removedAt !== 'string')
    )
      return null;
    linked.push({
      id: child.id,
      name: child.name,
      ...(child.removedAt === undefined ? {} : { removedAt: child.removedAt }),
    });
  }
  return linked;
}

function parseSpaces(input: unknown): { id: string; label: string }[] | null {
  if (!Array.isArray(input)) return null;
  const spaces: { id: string; label: string }[] = [];
  for (const space of input) {
    if (typeof space !== 'object' || space === null || typeof space.id !== 'string' || typeof space.label !== 'string')
      return null;
    spaces.push({ id: space.id, label: space.label });
  }
  return spaces;
}

function parseArtifactItems(input: unknown): ArtifactItem[] | null {
  if (!Array.isArray(input)) return null;
  const items: ArtifactItem[] = [];
  for (const item of input) {
    if (
      typeof item !== 'object' ||
      item === null ||
      typeof item.path !== 'string' ||
      !item.path ||
      item.path.startsWith('/') ||
      item.path.includes('\\') ||
      item.path.split('/').some((part: string) => part === '..' || part === '.') ||
      typeof item.name !== 'string' ||
      !item.name ||
      typeof item.size !== 'number' ||
      !Number.isFinite(item.size) ||
      item.size < 0 ||
      typeof item.modifiedAt !== 'number' ||
      !Number.isFinite(item.modifiedAt) ||
      item.modifiedAt < 0
    )
      return null;
    items.push({ path: item.path, name: item.name, size: item.size, modifiedAt: item.modifiedAt });
  }
  return sortedArtifacts(items);
}
