const SPACE_ID = /^[a-z][a-z0-9-]{0,39}$/u;
const LEGACY_SHELF = 'artifact:host/';
const SPACE_PREFIX = 'space:';

/** Built-in labels follow the UI language; provider-owned names stay as supplied. */
export function spaceLabel(
  space: string,
  label: string | undefined,
  t: (key: string, fallback: string) => string,
): string {
  if (space === 'personal') return t('space.ui.personal', 'Personal');
  if (space === 'shared' && label === 'Shared') return t('space.ui.shared', 'Shared');
  return label ?? t('space.ui.title', 'Space');
}

/**
 * `space:<id>/<path>` names a file in a space. The older `artifact:host/<path>` meant the host shelf,
 * which is Personal now, so it keeps opening the same file.
 */
export function parseSpaceReference(reference: string): { space: string; path: string } | undefined {
  const trimmed = reference.trim().replace(/^@/u, '');
  let space: string;
  let path: string;
  if (trimmed.startsWith(LEGACY_SHELF)) {
    space = 'personal';
    path = trimmed.slice(LEGACY_SHELF.length);
  } else if (trimmed.startsWith(SPACE_PREFIX)) {
    const body = trimmed.slice(SPACE_PREFIX.length);
    const slash = body.indexOf('/');
    if (slash < 0) return undefined;
    space = body.slice(0, slash);
    path = body.slice(slash + 1);
  } else return undefined;
  // oxlint-disable-next-line no-control-regex -- control characters never name a file a person can see.
  if (!SPACE_ID.test(space) || path.includes('\\') || /[\u0000-\u001f\u007f]/u.test(path)) return undefined;
  if (path.split('/').some((part) => part === '' || part === '.' || part === '..')) return undefined;
  return { space, path };
}

/** `space:<id>/<path>`, the reference a person can paste into a session. */
export function spaceReference(space: string, path: string): string {
  return `${SPACE_PREFIX}${space}/${path}`;
}

export function spaceTabId(space: string, path: string): string {
  return `space:${encodeURIComponent(space)}:${encodeURIComponent(path)}`;
}

export interface PairedComputer {
  hostId: string;
  label: string;
  person?: { issuer: string; subject: string };
  connected?: boolean;
}

/**
 * The computers one combined Home card covers: those of the card's person, grouped exactly as
 * Home groups a `combinesComputers` card. Unlinked computers join the phone's one account, or
 * each other when the phone holds several. Another person's computer is never read.
 */
export function computersOfOwner(computers: readonly PairedComputer[], hostId: string | undefined): PairedComputer[] {
  const people = new Set(computers.flatMap((computer) => (computer.person ? [JSON.stringify(computer.person)] : [])));
  const unlinked = people.size === 1 ? [...people][0]! : 'unlinked';
  const owner = (computer: PairedComputer) => (computer.person ? JSON.stringify(computer.person) : unlinked);
  const own = computers.find((computer) => computer.hostId === hostId);
  return own ? computers.filter((computer) => owner(computer) === owner(own)) : [];
}
