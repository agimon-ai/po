import type { PoChildSessionInput } from '@agimon-ai/po-core/childSession';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { HumanActor } from '@agimon-ai/po-core/serverPlugin';
import type { JsonValue, TranscriptPage, TranscriptPageRequest } from '@agimon-ai/po-core/sessionProtocol';
import type { OrgProfilePin } from '@agimon-ai/po-profile';
import { RpcTarget } from 'cloudflare:workers';
import { Deferred, Effect, Exit } from 'effect';

import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import { DoDeadlines, setSlot } from './doDeadlines';
import { DO_WORKSPACE, type FileRow, type FileStore } from './doFileSystem';
// Subagents in the Worker: each run is its own PoSessionObject, a whole Po session with its own storage, packages and
// tools under the parent's tool policy. Its `/workspace` is the parent's, over RPC, so its edits land where the parent
// sees them. Only tools bound to the parent's runtime, such as Team's intercom, call back into the parent.
import { durableObjectPath } from './durableObjectPath';
import type { PoWorkerEnv } from './poSessionObject';
import { remoteChildLane } from './remoteChildSession';
import type {
  RemoteChild,
  RemoteChildConnector,
  RemoteChildEvent,
  RemoteChildInit,
  RemoteChildParentLink,
  RemoteChildRecord,
} from './remoteChildSessionTypes';
import { artifactMount } from './subagentArtifacts';

export { parentWorkspaceRows } from './subagentArtifacts';

/** A subagent object deletes itself this long after it started, finished or not. */
export const SUBAGENT_LIFETIME_MS = 6 * 60 * 60_000;
export const SUBAGENT_KEY = 'po-subagent';
const RUN_PREFIX = 'po-subagent-run:';

/** Whose credentials and resources a subagent's session uses: its parent session's. */
export interface SubagentOwner {
  readonly workspaceId?: string;
  readonly tenant?: { readonly org: string; readonly workspaceId: string };
  readonly sessionId: string;
  /** What a wrapping host class tagged the parent with, such as the hosted app's org; the child adopts it first. */
  readonly host?: string;
  /** Who started the parent session; the child's Space moves are theirs. */
  readonly startedBy?: PoSessionStarter;
  /** The parent was admitted without a profile. Keep that choice on forks and after release. */
  readonly noProfile?: true;
  /** For a named child, the only object that can admit the run's profile. */
  readonly profileParent?: string;
}

export interface SubagentProfileAdmission {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly member: PoSessionStarter;
  readonly pin: OrgProfilePin;
}

export function subagentProfileKey(runId: string): string {
  return `po-subagent-profile:${runId}`;
}

/** How a run's prompt ended, as the child reports it to its parent. */
export type SubagentResult = { readonly text?: string } | { readonly error: string };

/** Parent side: prompts waiting on their child's report, by run id. */
export class SubagentWaiters {
  readonly #waiting = new Map<string, Deferred.Deferred<string | undefined, Error>[]>();

  wait(runId: string): Promise<string | undefined> {
    const deferred = Deferred.makeUnsafe<string | undefined, Error>();
    this.#waiting.set(runId, [...(this.#waiting.get(runId) ?? []), deferred]);
    return Effect.runPromise(Deferred.await(deferred));
  }

  /** False when nothing waits, such as after this object was evicted. */
  settle(runId: string, result: SubagentResult): boolean {
    const waiting = this.#waiting.get(runId);
    this.#waiting.delete(runId);
    for (const deferred of waiting ?? []) {
      Deferred.doneUnsafe(deferred, 'error' in result ? Exit.fail(new Error(result.error)) : Exit.succeed(result.text));
    }
    return waiting !== undefined;
  }
}

export interface SubagentParent {
  readonly parentObjectId: string;
  readonly org: string;
  readonly workspaceId: string;
  readonly parentSessionId: string;
  readonly parentIncarnation: number;
}

export function sameSubagentParent(left?: SubagentParent, right?: SubagentParent): boolean {
  return (
    left === right ||
    (!!left &&
      !!right &&
      left.parentObjectId === right.parentObjectId &&
      left.org === right.org &&
      left.workspaceId === right.workspaceId &&
      left.parentSessionId === right.parentSessionId &&
      left.parentIncarnation === right.parentIncarnation)
  );
}

export interface SubagentRecord {
  readonly parent?: SubagentParent;
  readonly owner: SubagentOwner;
  readonly init: RemoteChildInit;
  readonly expiresAt: number;
  /** The parent's `/workspace` file size limit, which the child's file tools keep to. */
  readonly maxFileBytes: number;
  /** A fork's history is written once, on the first start. */
  readonly seeded?: boolean;
}

export type SubagentEnv = Pick<PoWorkerEnv, 'PO_SESSIONS' | 'PO_ARTIFACTS'>;

/** The parent workspace and session artifacts, row by row. */
export interface SubagentWorkspace {
  get(target: string): Promise<FileRow | undefined>;
  children(directory: string): Promise<FileRow[]>;
  openRange(row: FileRow, offset: number, length: number): Promise<Uint8Array>;
  load(row: FileRow): Promise<Uint8Array>;
  /** With `onlyNew`, false means the target already existed and nothing was written. */
  put(target: string, kind: FileRow['kind'], content: Uint8Array | null, onlyNew?: boolean): Promise<boolean>;
  delete(target: string): Promise<void>;
  move(source: string, destination: string, onlyNew?: boolean): Promise<boolean>;
}

/** The child object's RPC surface, as the parent calls it. */
interface SubagentObject {
  subagentStart(
    name: string,
    owner: SubagentOwner,
    init: RemoteChildInit,
    maxFileBytes: number,
    link: RemoteChildParentLink,
    workspace: SubagentWorkspace,
    parent?: SubagentParent,
  ): Promise<void>;
  /** Starts the prompt and returns; the child reports how it ended through its parent's `subagentSettled`. */
  subagentPrompt(name: string, input: PoChildSessionInput): Promise<void>;
  subagentSteer(name: string, input: PoChildSessionInput, delivery: 'steer' | 'followUp'): Promise<void>;
  subagentAbort(name: string): Promise<void>;
  /** Reads on the parent's files as they are now: a child reopened for the read boots on them. */
  subagentTranscript(
    name: string,
    request: Omit<TranscriptPageRequest, 'threadId'>,
    workspace: SubagentWorkspace,
  ): Promise<TranscriptPage>;
  subagentRelease(name: string): Promise<void>;
  subagentPurge(name: string): Promise<void>;
}

/** A child's object name: under its parent's object id, so no URL route can name it. */
export function subagentName(parentObjectId: string, runId: string): string {
  return `${parentObjectId}/subagent/${runId}`;
}

/** The parent's side of one run, passed to the child as an RPC stub. */
class SubagentParentLink extends RpcTarget implements RemoteChildParentLink {
  readonly #link: RemoteChildParentLink;
  constructor(link: RemoteChildParentLink) {
    super();
    this.#link = link;
  }
  executeTool(
    name: string,
    toolCallId: string,
    params: JsonValue,
    update: Parameters<RemoteChildParentLink['executeTool']>[3],
  ) {
    return this.#link.executeTool(name, toolCallId, params, update);
  }
  async allowsOperation(name: string) {
    return (await this.#link.allowsOperation?.(name)) === true;
  }
  async allowsMember(fullName: string) {
    return (await this.#link.allowsMember?.(fullName)) === true;
  }
  hold() {
    return this.#link.hold();
  }
  event(event: RemoteChildEvent) {
    return this.#link.event(event);
  }
}

/** The parent grants its workspace and only its own session artifact folder. */
export class SubagentWorkspaceTarget extends RpcTarget implements SubagentWorkspace {
  readonly #files: FileStore;
  readonly #mount;
  constructor(files: FileStore, parentId: string | undefined, runId: string) {
    super();
    this.#files = files;
    this.#mount = parentId === undefined ? undefined : artifactMount(parentId, runId);
  }
  #resolve(target: string) {
    if (typeof target !== 'string' || durableObjectPath.normalize(target) !== target || target.includes('\0'))
      throw new Error('Invalid subagent path');
    if (target === DO_WORKSPACE || target.startsWith(DO_WORKSPACE + '/')) return { path: target, mount: undefined };
    if (!this.#mount) throw new Error('Outside subagent workspace');
    return { path: this.#mount.toParent(target), mount: this.#mount };
  }
  async get(target: string) {
    const resolved = this.#resolve(target);
    const row = await this.#files.get(resolved.path);
    return row && resolved.mount ? { ...row, path: resolved.mount.toChild(row.path) } : row;
  }
  async children(directory: string) {
    const { path, mount } = this.#resolve(directory);
    const rows = await this.#files.children(path);
    return mount ? rows.map((row) => ({ ...row, path: mount.toChild(row.path) })) : rows;
  }
  async openRange(row: FileRow, offset: number, length: number) {
    if (!this.#files.openRange) throw new Error('Range reads unavailable');
    return this.#files.openRange({ ...row, path: this.#resolve(row.path).path }, offset, length);
  }
  async load(row: FileRow) {
    return this.#files.load({ ...row, path: this.#resolve(row.path).path });
  }
  // Writes notify the parent's watchers, which only see changes made through its own file system.
  async put(target: string, kind: FileRow['kind'], content: Uint8Array | null, onlyNew?: boolean) {
    const { path } = this.#resolve(target);
    try {
      await this.#files.put(path, kind, content, onlyNew);
    } catch (error) {
      // An error class does not survive RPC, so a taken destination crosses as false.
      if (error instanceof DestinationTaken) return false;
      throw error instanceof Error ? error : new Error('Workspace write failed.', { cause: error });
    }
    this.#files.changed(path);
    return true;
  }
  async delete(target: string) {
    const { path } = this.#resolve(target);
    await this.#files.delete(path);
    this.#files.changed(path);
  }
  async move(source: string, destination: string, onlyNew?: boolean) {
    const from = this.#resolve(source);
    const to = this.#resolve(destination);
    if (from.mount !== to.mount) throw new Error('Cannot move across subagent mounts');
    try {
      await this.#files.move(from.path, to.path, onlyNew);
    } catch (error) {
      if (error instanceof DestinationTaken) return false;
      throw error;
    }
    this.#files.changed(from.path, to.path);
    return true;
  }
}

/** Parent side: children over `PO_SESSIONS`, run records in the parent object's own storage. */
export function cloudChildConnector(
  env: SubagentEnv,
  storage: DurableObjectStorage,
  parentObjectId: string,
  owner: SubagentOwner,
  files: FileStore,
  waiters: SubagentWaiters,
  admitProfile?: (init: RemoteChildInit, signal?: AbortSignal) => Promise<void>,
  parent?: () => Promise<Omit<SubagentParent, 'parentObjectId'> | undefined>,
  locationHint?: DurableObjectLocationHint,
): RemoteChildConnector {
  const workspace = (runId: string) =>
    new SubagentWorkspaceTarget(files, env.PO_ARTIFACTS ? owner.sessionId : undefined, runId);
  const child = (runId: string) => {
    const name = subagentName(parentObjectId, runId);
    return {
      runId,
      name,
      stub: env.PO_SESSIONS.get(env.PO_SESSIONS.idFromName(name), { locationHint }) as unknown as SubagentObject,
    };
  };
  const remote = ({ runId, name, stub }: ReturnType<typeof child>): RemoteChild => ({
    // Waiting first, so a fast child cannot report before anyone listens.
    async prompt(input) {
      const answer = waiters.wait(runId);
      try {
        await stub.subagentPrompt(name, input);
      } catch (error) {
        waiters.settle(runId, { error: error instanceof Error ? error.message : String(error) });
      }
      return answer;
    },
    steer: (input, delivery) => stub.subagentSteer(name, input, delivery),
    abort: () => stub.subagentAbort(name),
    readTranscriptPage: (request) => stub.subagentTranscript(name, request, workspace(runId)),
    release: () => stub.subagentRelease(name),
  });
  return {
    async start(init, link, signal) {
      const admission = await parent?.();
      await admitProfile?.(init, signal);
      signal?.throwIfAborted();
      const target = child(init.runId);
      await target.stub.subagentStart(
        target.name,
        owner,
        init,
        files.maxFileBytes(DO_WORKSPACE),
        new SubagentParentLink(link),
        workspace(init.runId),
        admission && { ...admission, parentObjectId },
      );
      return remote(target);
    },
    attach: (runId) => remote(child(runId)),
    store: {
      list: async () => [...(await storage.list<RemoteChildRecord>({ prefix: RUN_PREFIX })).values()],
      save: (record) => storage.put(`${RUN_PREFIX}${record.request.runId}`, record),
    },
  };
}

/** Deletes the children a parent started, before the parent's own storage goes. */
export async function purgeSubagents(
  env: SubagentEnv,
  storage: DurableObjectStorage,
  parentObjectId: string,
  locationHint?: DurableObjectLocationHint,
) {
  const runs = await storage.list<RemoteChildRecord>({ prefix: RUN_PREFIX });
  // A child that cannot be reached now still deletes itself when its lifetime ends.
  await Promise.allSettled(
    [...runs.values()].map((record) => {
      const name = subagentName(parentObjectId, record.request.runId);
      return (
        env.PO_SESSIONS.get(env.PO_SESSIONS.idFromName(name), { locationHint }) as unknown as SubagentObject
      ).subagentPurge(name);
    }),
  );
}

/** How the session object runs a subagent's session. */
export interface SubagentSessions {
  /** Boots, or returns, the run's session. Its `/workspace` reads through `workspace`. */
  open(record: SubagentRecord, workspace: () => SubagentWorkspace | undefined): Promise<HeadlessSessionHost['runtime']>;
  authorizePrompt(record: SubagentRecord): Promise<Extract<HumanActor, { kind: 'member' }>>;
  /** Closes the run's session before its storage goes. */
  close(): Promise<void>;
}

type Duplicable<T> = T & { dup?: () => T };
/** Workers RPC disposes a stub argument when the call returns; a run keeps calling its parent after that. */
const kept = <T>(stub: T): T => (stub as Duplicable<T>).dup?.() ?? stub;

/** Child side: one subagent run in this object. */
export class SubagentHost {
  readonly #deadlines: DoDeadlines;
  readonly #storage: DurableObjectStorage;
  readonly #sessions: SubagentSessions;
  #lane: Promise<RemoteChild> | undefined;
  #link: RemoteChildParentLink | undefined;
  #workspace: SubagentWorkspace | undefined;

  constructor(storage: DurableObjectStorage, sessions: SubagentSessions) {
    this.#storage = storage;
    this.#deadlines = new DoDeadlines(storage);
    this.#sessions = sessions;
  }

  /** The parent's link while a parent is attached, for the tools whose bodies run there. */
  parentLink(): RemoteChildParentLink | undefined {
    return this.#link;
  }

  async owns(): Promise<boolean> {
    return (await this.#storage.get(SUBAGENT_KEY)) !== undefined;
  }

  /** Starts the run, or re-attaches a restarted parent to it. The lifetime runs from the first start. */
  async start(
    owner: SubagentOwner,
    init: RemoteChildInit,
    maxFileBytes: number,
    link: RemoteChildParentLink,
    workspace: SubagentWorkspace,
    parent?: SubagentParent,
  ): Promise<void> {
    const stored = await this.#storage.get<SubagentRecord>(SUBAGENT_KEY);
    if (
      stored &&
      (stored.expiresAt <= Date.now() ||
        stored.init.runId !== init.runId ||
        !sameSubagentParent(stored.parent, parent) ||
        stored.owner.profileParent !== owner.profileParent)
    )
      throw new Error('Wrong subagent profile admission');
    if (!stored) {
      const expiresAt = Date.now() + SUBAGENT_LIFETIME_MS;
      await this.#deadlines.update(async (state, tx) => {
        await tx.put(SUBAGENT_KEY, { owner, init, expiresAt, maxFileBytes, parent } satisfies SubagentRecord);
        setSlot(state, 'subagent-expiry', expiresAt);
      });
    }
    this.#link = kept(link);
    this.#workspace = kept(workspace);
    await this.lane();
  }

  /** The run's lane, reopened after this object was evicted. */
  lane(): Promise<RemoteChild> {
    this.#lane ??= this.#retryable(this.#open());
    return this.#lane;
  }

  /** The parent's files as they are now, for a session reopened without its parent attached. */
  attachWorkspace(workspace: SubagentWorkspace): void {
    this.#workspace = kept(workspace);
  }

  /** The run's session closed, such as on its own idle release: the next call opens it again. */
  sessionClosed(): void {
    this.#lane = undefined;
  }

  /**
   * Runs a prompt in this object and reports its end through `report`, so no call stays open for a whole turn. A
   * repeated prompt, such as a restarted parent's, waits on the same admitted request and reports the same answer.
   */
  prompt(input: PoChildSessionInput, report: (result: SubagentResult) => Promise<void>): Promise<void> {
    return this.lane()
      .then((lane) => lane.prompt(input))
      .then(
        (text) => report(text === undefined ? {} : { text }),
        (error: unknown) => report({ error: error instanceof Error ? error.message : String(error) }),
      );
  }

  async release(): Promise<void> {
    const lane = this.#lane;
    this.#lane = undefined;
    this.#link = undefined;
    this.#workspace = undefined;
    // A lane that failed to open has nothing to release.
    await (await lane?.catch(() => undefined))?.release();
  }

  /** The alarm: true when this object is a subagent, deleting it once its lifetime ended. */
  async expire(now = Date.now()): Promise<boolean> {
    const record = await this.#storage.get<SubagentRecord>(SUBAGENT_KEY);
    if (!record) return false;
    const slot = await this.#deadlines.get('subagent-expiry');
    if (now < record.expiresAt || (slot && now < slot.at)) {
      await this.#deadlines.update((state) => {
        if (state.slots['subagent-expiry']?.gen === slot?.gen && (!slot || slot.at < record.expiresAt))
          setSlot(state, 'subagent-expiry', record.expiresAt);
      });
      return true;
    }
    await this.#purge(slot?.gen);
    return true;
  }

  async purge(): Promise<void> {
    await this.#purge((await this.#deadlines.get('subagent-expiry'))?.gen);
  }

  async #purge(gen: number | undefined): Promise<void> {
    // A lane that failed to open has nothing to stop; its storage still goes.
    const lane = await this.#lane?.catch(() => undefined);
    this.#lane = undefined;
    this.#link = undefined;
    this.#workspace = undefined;
    try {
      await lane?.abort();
      await lane?.release();
      await this.#sessions.close();
    } finally {
      const current =
        gen !== undefined
          ? await this.#deadlines.clearIfGen('subagent-expiry', gen)
          : !(await this.#deadlines.get('subagent-expiry'));
      if (current) await this.#storage.deleteAll();
    }
  }

  async #open(): Promise<RemoteChild> {
    const record = await this.#storage.get<SubagentRecord>(SUBAGENT_KEY);
    if (!record || record.expiresAt <= Date.now()) throw new Error('This subagent has expired.');
    const runtime = await this.#sessions.open(record, () => this.#workspace);
    const lane = await remoteChildLane(runtime, {
      init: record.init,
      link: () => this.#link,
      seed: !record.seeded,
      ...(record.owner.profileParent === undefined
        ? {}
        : { authorizePrompt: () => this.#sessions.authorizePrompt(record) }),
    });
    if (!record.seeded) await this.#storage.put(SUBAGENT_KEY, { ...record, seeded: true } satisfies SubagentRecord);
    return lane;
  }

  /** A failed open must not pin the object; the next call tries again. */
  #retryable(lane: Promise<RemoteChild>): Promise<RemoteChild> {
    const pending: Promise<RemoteChild> = lane.catch((error: unknown) => {
      if (this.#lane === pending) this.#lane = undefined;
      throw error instanceof Error ? error : new Error('Subagent lane failed to open.', { cause: error });
    });
    return pending;
  }
}
