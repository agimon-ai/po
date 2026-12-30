import { PO_USER_MCP_CONFIG_FILE } from '@agimon-ai/po-core/mcpProjection';
import { BACKGROUND_CONTEXT, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { createMcpHostSettings } from '../mcpHostSettings';
import { userMcpFilePaths } from '../mcpHubApi/http';
import { mcpServerRevision, parseMcpServerAddition } from '../mcpServerConfig';
import { isProxyWrapper } from '../proxyWrapper';
import type { PoMcpRemoteServer } from '../remoteMcp/type';
import type { SavedMcpSkip, SavedMcpState, SavedMcpStateLocation } from './type';

export type { SavedMcpSkip, SavedMcpState, SavedMcpStateLocation } from './type';

const LOCAL_UNAVAILABLE = 'Local command servers cannot run on this host.';
const NOT_A_SERVER = 'This entry is not a server definition.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/** The saved server file's object, or an empty one when it is missing. A file that cannot be read is refused, never empty. */
async function readServerDocument(fs: FileSystem, filePath: string): Promise<Record<string, unknown>> {
  const text = await readTextIfExists(fs, filePath, BACKGROUND_CONTEXT);
  if (text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${PO_USER_MCP_CONFIG_FILE} is not valid JSON.`, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`${PO_USER_MCP_CONFIG_FILE} must hold a JSON object.`);
  return parsed;
}

/** Splits the saved entries into the remote servers a session connects to and the ones it cannot, each with its reason. */
function sortEntries(document: Record<string, unknown>): {
  servers: PoMcpRemoteServer[];
  skipped: SavedMcpSkip[];
} {
  const entries = document.mcpServers ?? {};
  if (!isRecord(entries)) throw new Error(`mcpServers in ${PO_USER_MCP_CONFIG_FILE} must be an object.`);
  const servers: PoMcpRemoteServer[] = [];
  const skipped: SavedMcpSkip[] = [];
  for (const [name, definition] of Object.entries(entries)) {
    // Po strips its own proxy wrapper entry everywhere, so it is neither a server nor a skip.
    if (isProxyWrapper(name)) continue;
    if (!isRecord(definition)) {
      skipped.push({ name, reason: NOT_A_SERVER });
      continue;
    }
    if ('command' in definition) {
      skipped.push({ name, reason: LOCAL_UNAVAILABLE });
      continue;
    }
    // The same checks the settings page applied when it saved the entry.
    const parsed = parseMcpServerAddition(name, definition, undefined);
    if (!parsed.ok) {
      skipped.push({ name, reason: parsed.error });
      continue;
    }
    const { entry } = parsed.value;
    if ('url' in entry) servers.push({ name, url: entry.url, headers: entry.headers ?? {} });
  }
  return { servers: servers.sort(byName), skipped: skipped.sort(byName) };
}

/**
 * Reads what the settings page saved, from the host filesystem its hub API wrote it to, in the shape a session
 * consumes: the host that owns the files calls this to answer sessions that run elsewhere. A file that cannot be
 * read or parsed rejects, so a caller never mistakes a broken read for "nothing saved".
 */
export async function readSavedMcpState(
  fs: FileSystem,
  location: SavedMcpStateLocation,
  path: Path.Path,
): Promise<SavedMcpState> {
  const paths = userMcpFilePaths(location.homeDirectory, location.environment, path);
  if (!paths) throw new Error('Po has no home directory on this host.');
  const [document, autoApproveDestructiveTools] = await Promise.all([
    readServerDocument(fs, paths.config),
    createMcpHostSettings(path, () => fs).load(paths.settings),
  ]);
  const { servers, skipped } = sortEntries(document);
  return {
    autoApproveDestructiveTools,
    servers,
    skipped,
    // Only what a session reads: a key no session uses, or an entry it must skip, is not a change.
    revision: mcpServerRevision({ autoApproveDestructiveTools, servers }),
  };
}
