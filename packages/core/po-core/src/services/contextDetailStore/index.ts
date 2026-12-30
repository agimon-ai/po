import { safeName } from '@agimon-ai/po-contract/sessionFiles';

import { CONTEXT_DETAIL_VERSION } from '../../constants/contextApi';
import type { PoPlatform } from '../../schemas/platform';
import type { ContextDetailFile, ContextItemDetail, ContextItemKind } from '../../types/contextApi';
import type { ContextProjection } from '../contextProjection';
import { piAgentDirectory } from '../piSettings';
import { requirePath } from '../platformFiles/path';

/**
 * Where the agent leaves the composition's detail for the session API to find.
 *
 * The two are separate processes: the inventory only exists inside the agent,
 * and the API that answers the browser is served by the session's host. Every
 * other package-owned API in the repository bridges that gap through the
 * filesystem rather than through the frame protocol, and this one follows,
 * because a file is also what makes the answer survive the agent going quiet
 * between turns.
 *
 * One file per session, replaced whole. The detail is a projection of the
 * composition, not a log of it, so an older copy has no reader. The host's
 * `PoPrivateDocuments` keeps it owner-only; a host without one stores nothing.
 */

const DIRECTORY_NAME = 'po-context';

export { safeName } from '@agimon-ai/po-contract/sessionFiles';

function contextDetailPath(
  platform: Pick<PoPlatform, 'path' | 'homeDirectory'>,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const path = requirePath(platform.path);
  return path.join(
    piAgentDirectory(environment, platform.homeDirectory, path),
    DIRECTORY_NAME,
    `${safeName(sessionId)}.json`,
  );
}

/**
 * Publishes the detail for one session.
 *
 * Written through a temporary file so a reader never sees half a document, and
 * failures are reported to the caller rather than thrown: the panel works
 * without this, and a session must not be lost to a full disk.
 */
export function writeContextDetail(
  platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  revision: number,
  items: readonly ContextItemDetail[],
  environment: Readonly<Record<string, string | undefined>>,
  projection?: ContextProjection,
): boolean {
  if (platform?.privateDocuments === undefined) return false;
  const payload: ContextDetailFile = {
    version: CONTEXT_DETAIL_VERSION,
    revision,
    items,
    ...(projection === undefined ? {} : { projection }),
  };
  return platform.privateDocuments.replace(
    contextDetailPath(platform, sessionId, environment),
    JSON.stringify(payload),
  );
}

/**
 * Drops a session's file. Called when the session ends, so the directory does not grow forever.
 * False when it stays; the next session with this id overwrites it.
 */
export function removeContextDetail(
  platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  // Nothing was written without the capability, so nothing stays.
  return platform?.privateDocuments?.remove(contextDetailPath(platform, sessionId, environment)) ?? true;
}

function parseDetail(text: string | undefined): ContextDetailFile | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isDetailFile(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isDetailFile(value: unknown): value is ContextDetailFile {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.version === CONTEXT_DETAIL_VERSION && Array.isArray(candidate.items);
}

/** What the session wrote, or undefined when it has not written yet. */
export function readContextDetail(
  platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
): ContextDetailFile | undefined {
  return parseDetail(platform?.privateDocuments?.read(contextDetailPath(platform, sessionId, environment)));
}

/** Async read for HTTP handlers so context.current and item reads never block the event loop. */
export async function readContextDetailAsync(
  platform: Pick<PoPlatform, 'path' | 'homeDirectory' | 'privateDocuments'> | undefined,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<ContextDetailFile | undefined> {
  return parseDetail(await platform?.privateDocuments?.readAsync(contextDetailPath(platform, sessionId, environment)));
}

/** One row's detail, matched the way the panel identifies it. */
export function findContextItem(
  file: ContextDetailFile,
  itemKind: ContextItemKind,
  name: string,
): ContextItemDetail | undefined {
  return file.items.find((item) => item.itemKind === itemKind && item.name === name);
}
