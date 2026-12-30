import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { RegistryTransfer } from '@agimon-ai/po-contract/registry';
import { type OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { PoWorkspaceSandboxProvider } from '@agimon-ai/po-core/workspaceSandboxes';
import type { RegistryStore } from '@agimon-ai/po-registry';
import type { OpenSessionRegistry } from '@agimon-ai/po-session/history';
import { Hex } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';
import { openStoppedRegistry } from './sandboxOfflineRegistry';

const { path } = cliHost;
const { validateDurableSessionFile } = cliHost.drivers;
const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => path.resolve(base, target),
  });

/**
 * Sessions follow their workspace into and out of its sandbox. A sandbox runs with its own Po home `P` on host disk
 * (agent folder `P/agent`), so handing a session over is a rename of its own files between the host's Po home and
 * `P`. The host moves files in `P` only while the sandbox is stopped.
 */

/** Why a saved session cannot resume: its folder (a deleted worktree or container checkout) is gone. */
export const sessionFolderGone = (cwd: string) => `The folder this session ran in no longer exists: ${cwd}`;
const DURABLE_SESSIONS = path.join('server', 'sessions', 'durable-v1');
const DELIVERY = path.join('session', 'delivery');
const SERVER = 'server';
const AGENT = 'agent';
const PACKAGE_STATE_PREFIX = 'po-';
const SQLITE = '.sqlite';
const SIDECARS = ['', '-wal', '-shm'] as const;
const LOCK_SUFFIXES = ['.po-v4.lock', '.po-v4.lock.recovery'] as const;
const HASH_LENGTH = 16;

/** One Po home: its root and its agent folder. */
export interface SessionHome {
  readonly poHome: string;
  readonly agentDir: string;
}

/** A session entry, relative to the Po home or to its agent folder. */
export interface SessionEntry {
  readonly base: 'poHome' | 'agentDir';
  readonly relative: string;
}

export interface MoveOutcome {
  readonly moved: readonly string[];
  /** Entries left where they were, with the reason. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

const isLock = (name: string): boolean => LOCK_SUFFIXES.some((suffix) => name.endsWith(suffix));
const sessionHash = (sessionId: string): string => {
  const digest = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(sessionId));
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Hex.encode(digest).slice(0, HASH_LENGTH);
};

async function names(directory: string): Promise<string[]> {
  try {
    return (await getFs().readdir(directory)) as string[];
  } catch {
    // A folder that does not exist holds no entries of this session.
    return [];
  }
}

/** The home a sandbox Po home `P` implies: its agent folder is `P/agent`. */
export function sandboxSessionHome(poHome: string): SessionHome {
  return { poHome, agentDir: path.join(poHome, AGENT) };
}

/**
 * The entries that belong to one session alone: its durable database and sidecars, its po-session delivery database,
 * and in each `po-*` package folder the entries named for it (the id, `<id>.*`, or the id's 16-hex sha256 prefix,
 * which plan pointers and file-edit timelines use). Never auth, models, server state, shared databases or locks.
 */
export async function selectSessionEntries(
  agentDir: string,
  poHome: string,
  sessionId: string,
): Promise<SessionEntry[]> {
  if (sessionId === '' || sessionId.includes('/') || sessionId.includes('\\') || sessionId.startsWith('.')) return [];
  const entries: SessionEntry[] = [];
  const present = async (base: string, relative: string): Promise<boolean> =>
    (await entryInfo(path.join(base, relative))) !== undefined;
  for (const suffix of SIDECARS) {
    const relative = path.join(DURABLE_SESSIONS, `${sessionId}${SQLITE}${suffix}`);
    if (await present(agentDir, relative)) entries.push({ base: 'agentDir', relative });
  }
  for (const suffix of SIDECARS) {
    const relative = path.join(DELIVERY, `${sessionId}${SQLITE}${suffix}`);
    if (await present(poHome, relative)) entries.push({ base: 'poHome', relative });
  }
  const hash = sessionHash(sessionId);
  for (const folder of await names(agentDir)) {
    if (!folder.startsWith(PACKAGE_STATE_PREFIX)) continue;
    const folderPath = path.join(agentDir, folder);
    if (!(await entryInfo(folderPath))?.isDirectory()) continue;
    for (const name of await names(folderPath)) {
      if (isLock(name)) continue;
      if (name === sessionId || name.startsWith(`${sessionId}.`) || name.includes(hash))
        entries.push({ base: 'agentDir', relative: path.join(folder, name) });
    }
  }
  return entries;
}

async function entryInfo(entry: string) {
  try {
    return await cliHost.hostControlFiles.lstat(entry);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error instanceof Error ? error : new Error('The sandbox entry cannot be inspected.', { cause: error });
  }
}

/** Why `entry` cannot move: a symbolic link or anything that is not a regular file or folder, at any depth. */
async function unsafeEntry(entry: string): Promise<string | undefined> {
  const info = await cliHost.hostControlFiles.lstat(entry);
  if (info.isSymbolicLink()) return 'symbolic link';
  if (info.isFile()) return undefined;
  if (!info.isDirectory()) return 'not a regular file or folder';
  for (const name of (await getFs().readdir(entry)) as string[]) {
    const reason = await unsafeEntry(path.join(entry, name));
    if (reason !== undefined) return `${reason} inside`;
  }
  return undefined;
}

/**
 * Moves one file or folder by rename (both sides share a filesystem). Skips a missing source, a target name that
 * already exists, and a source that is or holds a symbolic link or anything but regular files and folders.
 */
export async function moveEntries(from: string, to: string): Promise<MoveOutcome> {
  if ((await entryInfo(from)) === undefined) return { moved: [], skipped: [] };
  if ((await entryInfo(to)) !== undefined)
    return { moved: [], skipped: [{ path: from, reason: 'already exists at the target' }] };
  const reason = await unsafeEntry(from);
  if (reason !== undefined) return { moved: [], skipped: [{ path: from, reason }] };
  await getFs().mkdir(path.dirname(to), { recursive: true });
  await getFs().rename(from, to);
  return { moved: [to], skipped: [] };
}

/** Moves every entry of one session from one Po home to another. Entries already moved are skipped quietly. */
export async function moveSession(sessionId: string, from: SessionHome, to: SessionHome): Promise<MoveOutcome> {
  const moved: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  for (const entry of await selectSessionEntries(from.agentDir, from.poHome, sessionId)) {
    const outcome = await moveEntries(
      path.join(from[entry.base], entry.relative),
      path.join(to[entry.base], entry.relative),
    );
    moved.push(...outcome.moved);
    skipped.push(...outcome.skipped);
  }
  return { moved, skipped };
}

/** Deletes `*.po-v4.lock` and `*.po-v4.lock.recovery` under `root`. Symbolic links are neither followed nor removed. */
export async function clearStaleLocks(root: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of await names(root)) {
    const entry = path.join(root, name);
    const info = await entryInfo(entry);
    if (info?.isDirectory()) removed.push(...(await clearStaleLocks(entry)));
    else if (info?.isFile() && isLock(name)) {
      await getFs().rm(entry, { force: true });
      removed.push(entry);
    }
  }
  return removed;
}

const inside = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/**
 * The sandbox's open-session records the host may take: those of this workspace whose folder is its root or inside
 * it. Records whose folder is missing on host disk (a container worktree) are kept, and listed as unresumable.
 */
export async function importRecords(
  records: readonly OpenSessionRecord[],
  workspace: { readonly id: string; readonly root: string },
  exists: (file: string) => Promise<boolean> = (file) =>
    getFs()
      .access(file)
      .then(
        () => true,
        () => false,
      ),
): Promise<{ records: OpenSessionRecord[]; unresumable: string[] }> {
  const kept = records.filter(
    (record) =>
      record.workspaceId === workspace.id && path.isAbsolute(record.cwd) && inside(workspace.root, record.cwd),
  );
  const present = await Promise.all(kept.map((record) => exists(record.cwd)));
  return {
    records: kept,
    unresumable: kept.filter((_record, index) => !present[index]).map((record) => record.sessionId),
  };
}

/** The session ids a Po home holds: its durable databases and its open-session records. */
async function sessionIdsIn(home: SessionHome, records: readonly OpenSessionRecord[]): Promise<string[]> {
  const ids = new Set(records.map((record) => record.sessionId));
  for (const name of await names(path.join(home.agentDir, DURABLE_SESSIONS)))
    if (name.endsWith(SQLITE)) ids.add(name.slice(0, -SQLITE.length));
  return [...ids];
}

/** A provider that runs its sandboxes with a Po home on host disk, so sessions can be handed over. */
export type HandoffProvider = PoWorkspaceSandboxProvider &
  Required<Pick<PoWorkspaceSandboxProvider, 'sessionHome' | 'start' | 'stop'>>;

export function handoffProvider(provider: PoWorkspaceSandboxProvider | undefined): HandoffProvider | undefined {
  return provider?.sessionHome !== undefined && provider.start !== undefined && provider.stop !== undefined
    ? (provider as HandoffProvider)
    : undefined;
}

export interface SandboxSessionHandoffOptions {
  readonly host: SessionHome;
  /** The host's open-session registry. */
  readonly openSessions: OpenSessionRegistry;
  /** Saved, not live, host sessions of a workspace. */
  savedSessionIds(workspace: { readonly id: string; readonly root: string }): Promise<readonly string[]>;
  isLive(sessionId: string): boolean;
  registry(): RegistryStore;
  readonly homeScope: string;
  workspace(id: string): Workspace | undefined;
  onNotice(message: string): void;
}

type Workspace = { readonly id: string; readonly root: string };
interface Manifest {
  workspaceId: string;
  entries: SessionEntry[];
  register: boolean;
}
export interface SandboxSessionHandoff {
  hydrate(): Promise<void>;
  isTransferring(id: string): boolean;
  /**
   * Before the sandbox starts: moves saved host sessions and their records into it, then starts it. Answers the
   * sessions whose host records moved.
   */
  switchOn(
    workspace: { readonly id: string; readonly root: string },
    provider: HandoffProvider,
  ): Promise<readonly string[]>;
  /** Stops the sandbox, then moves its sessions and records back to the host. Answers the imported records. */
  switchOff(
    workspace: { readonly id: string; readonly root: string },
    provider: HandoffProvider,
  ): Promise<readonly string[]>;
  /**
   * A host session of a sandboxed workspace closed: its files move into the sandbox and, when it stays dormant, the
   * sandbox adopts its record. While the sandbox cannot be reached the host record stays, pending.
   */
  sessionClosed(sessionId: string, workspaceId: string, keepDormant: boolean, provider: HandoffProvider): Promise<void>;
  /** Replays pending transfers and saved sessions that an interrupted switch left behind. */
  retry(workspace: { readonly id: string; readonly root: string }, provider: HandoffProvider): Promise<void>;
  /** The workspace a closed host session was handed to in this run, so its removal goes to the sandbox. */
  handedOff(sessionId: string): string | undefined;
  forget(sessionId: string): void;
}

export function createSandboxSessionHandoff(options: SandboxSessionHandoffOptions): SandboxSessionHandoff {
  const { host, openSessions } = options;
  const handedOff = new Map<string, string>();
  const staging = new Set<string>();
  const pending = new Map<string, RegistryTransfer>();
  async function hydrate() {
    const transfers = await options.registry().transfers.list();
    pending.clear();
    for (const t of transfers) if (t.state === 'staged' || t.state === 'dest_committed') pending.set(t.sessionId, t);
  }
  async function advance(t: RegistryTransfer, state: RegistryTransfer['state']) {
    const next = { ...t, state, updatedAt: Date.now() };
    if (!(await options.registry().transfers.update(next, t.state)))
      throw new Error('Transfer conflict: ' + t.sessionId);
    if (state === 'completed') pending.delete(t.sessionId);
    else pending.set(t.sessionId, next);
    return next;
  }
  async function transfer(
    workspace: Workspace,
    provider: HandoffProvider,
    outbound: boolean,
    only?: { id: string; keep: boolean },
    retry = false,
  ) {
    return cliHost.drivers.workspace.withWorkspaceRegistryLock(
      path.join(host.agentDir, SERVER, 'sandbox-handoff'),
      async () => {
        const sandbox = sandboxSessionHome(await provider.sessionHome(workspace.id));
        if (!path.isAbsolute(sandbox.poHome) || path.resolve(sandbox.poHome) === path.resolve(host.poHome))
          throw new Error('Invalid sandbox home');
        const sourceHome = outbound ? options.homeScope : sandbox.agentDir;
        const destHome = outbound ? sandbox.agentDir : options.homeScope;
        const [from, to] = outbound ? [host, sandbox] : [sandbox, host];
        const ids = new Set<string>();
        for (const t of pending.values())
          if (
            t.sourceHome === sourceHome &&
            t.destHome === destHome &&
            (t.manifest as Manifest).workspaceId === workspace.id
          )
            ids.add(t.sessionId);
        if (only) ids.add(only.id);
        else if (outbound) {
          for (const id of await options.savedSessionIds(workspace)) if (!options.isLive(id)) ids.add(id);
          for (const r of openSessions.byWorkspace(workspace.id))
            if (!options.isLive(r.sessionId)) ids.add(r.sessionId);
        }
        if (retry && !ids.size) return [];
        await provider.stop(workspace.id);
        if ((await entryInfo(sandbox.poHome))?.isSymbolicLink()) throw new Error('Unsafe sandbox home');
        await clearStaleLocks(sandbox.poHome);
        const offline = await openStoppedRegistry(sandbox.poHome);
        const source = outbound ? openSessions : offline.sessions;
        const dest = outbound ? offline.sessions : openSessions;
        const changed: string[] = [];
        try {
          if (!outbound) for (const id of await sessionIdsIn(sandbox, source.list())) ids.add(id);
          for (const id of ids) {
            if (options.isLive(id)) throw new Error('Session still running: ' + id);
            const record = source.get(id);
            let t = pending.get(id);
            if (!t) {
              staging.add(id);
              try {
                if (dest.get(id)) throw new Error('Destination session already exists: ' + id);
                const entries = await selectSessionEntries(from.agentDir, from.poHome, id);
                for (const e of entries)
                  if (await entryInfo(path.join(to[e.base], e.relative)))
                    throw new Error('Destination already exists: ' + e.relative);
                const manifest: Manifest = {
                  workspaceId: workspace.id,
                  entries,
                  register: !!record && (only?.id !== id || only.keep),
                };
                const now = Date.now();
                t = {
                  transferId: crypto.randomUUID(),
                  sessionId: id,
                  sourceHome,
                  destHome,
                  sourceGeneration: record?.generation ?? 0,
                  state: 'staged',
                  manifest,
                  createdAt: now,
                  updatedAt: now,
                };
                if (options.isLive(id) || source.get(id)?.generation !== record?.generation)
                  throw new Error('Session changed during staging: ' + id);
                if (!(await options.registry().transfers.create(t))) throw new Error('Could not stage session: ' + id);
                pending.set(id, t);
              } finally {
                staging.delete(id);
              }
            }
            if (
              t.sourceHome !== sourceHome ||
              t.destHome !== destHome ||
              (record && record.generation !== t.sourceGeneration) ||
              (!record && t.sourceGeneration && t.state === 'staged')
            )
              throw new Error('Stale transfer: ' + id);
            const manifest = t.manifest as Manifest;
            if (t.state === 'staged') {
              let register = manifest.register;
              for (const e of manifest.entries) {
                const target = path.join(to[e.base], e.relative);
                const original = path.join(from[e.base], e.relative);
                if (!inside(from[e.base], original) || !inside(to[e.base], target))
                  throw new Error('Invalid transfer entry');
                const result = await moveEntries(original, target);
                for (const skip of result.skipped) {
                  if (skip.reason === 'already exists at the target' || e.relative.startsWith(DURABLE_SESSIONS))
                    throw new Error('Cannot move ' + original + ': ' + skip.reason);
                  options.onNotice('Session ' + id + ': ' + skip.path + ' was not moved (' + skip.reason + ').');
                }
                if (!result.skipped.length && !(await entryInfo(target)))
                  throw new Error('Missing transfer entry: ' + target);
              }
              if (!outbound) {
                const database = path.join(host.agentDir, DURABLE_SESSIONS, id + SQLITE);
                if (manifest.entries.some((e) => e.relative === path.join(DURABLE_SESSIONS, id + SQLITE))) {
                  try {
                    validateDurableSessionFile(database);
                  } catch (error) {
                    register = false;
                    options.onNotice('Session ' + id + ' from the sandbox is not readable here: ' + String(error));
                  }
                }
                if (record) {
                  const imported = await importRecords([record], workspace);
                  if (!imported.records.length) register = false;
                  if (imported.unresumable.length)
                    options.onNotice('Session ' + id + ' ran in a container worktree and cannot resume here.');
                }
              }
              if (register && record) {
                const existing = dest.get(id);
                if (
                  existing
                    ? existing.workspaceId !== record.workspaceId ||
                      existing.cwd !== record.cwd ||
                      existing.createdAt !== record.createdAt
                    : !(await dest.add(record))
                )
                  throw new Error('Session registration conflict: ' + id);
              }
              t = await advance({ ...t, manifest: { ...manifest, register } }, 'dest_committed');
            }
            if ((t.manifest as Manifest).register && !dest.get(id))
              throw new Error('Missing destination session: ' + id);
            if (source.get(id)?.generation !== record?.generation) throw new Error('Source session changed: ' + id);
            if (record) await source.remove(id);
            await advance(t, 'completed');
            if ((t.manifest as Manifest).register) changed.push(id);
            if (outbound) handedOff.set(id, workspace.id);
            else handedOff.delete(id);
          }
        } finally {
          await offline.close();
        }
        if (outbound) await provider.start(workspace);
        return changed;
      },
    );
  }
  return {
    hydrate,
    isTransferring: (id) => staging.has(id) || pending.has(id),
    switchOn: (workspace, provider) => transfer(workspace, provider, true),
    switchOff: (workspace, provider) => transfer(workspace, provider, false),
    async sessionClosed(id, workspaceId, keep, provider) {
      const workspace = options.workspace(workspaceId);
      if (!workspace) throw new Error('Unknown workspace: ' + workspaceId);
      await transfer(workspace, provider, true, { id, keep });
    },
    async retry(workspace, provider) {
      await transfer(workspace, provider, true, undefined, true);
    },
    handedOff: (id) => handedOff.get(id),
    forget: (id) => {
      handedOff.delete(id);
    },
  };
}
