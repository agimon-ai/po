import { HOME_ENTITY_LIMIT, type HomeProjection } from '@agimon-ai/po-core/hubChannel';
import type { PoHubChannelSource, PoHubSessionScope, PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import type { TaskDocument } from '../../../../models/task';
import { ActivePages } from '../../../../services/contextContribution';
import { resolveSessionKey, resolveStorePath } from '../../../../services/paths';
import { taskProjectionCache, webTask, type TaskProjection } from '../../../../services/taskProjection';
import { TaskStore } from '../../../../services/taskStore';
import { TASKS_CHANNEL_TYPE, type WebTask, type WebTasksPayload } from '../../../../types/webTasks';

interface TaskStoreSource {
  readonly snapshot: TaskDocument;
  readAsync(shouldApply?: () => boolean, onReadError?: (error: unknown) => void): Promise<TaskDocument>;
  dispose(): void;
}

function isTaskDocument(value: unknown): value is TaskDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    'rev' in value &&
    typeof value.rev === 'number' &&
    'tasks' in value &&
    Array.isArray(value.tasks)
  );
}

function isSessionGraph(
  value: unknown,
): value is { project: ReturnType<typeof taskProjectionCache>; document?: TaskDocument } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'project' in value &&
    typeof value.project === 'function' &&
    'document' in value &&
    (value.document === undefined || isTaskDocument(value.document))
  );
}

export interface TasksChannelOptions {
  readonly path: Path.Path;
  fileSystem?: FileSystem;
  /** Injectable for tests. The default opens the session tree's durable task store. */
  storeFor?: (scope: PoHubSessionScope) => TaskStoreSource;
}

/** A store that exists but cannot be read is not an empty list. */
const capabilities = { version: 1, list: true, detail: true, relationships: true, refresh: true } as const;
const UNAVAILABLE: WebTasksPayload = { capabilities, tasks: [], rev: 0, error: 'unavailable' };

const PAGE_SIZE = 3;
interface Viewer {
  generation: string;
  continuation?: string;
  sequence: number;
  pending?: string;
  receipt?: string;
}

/** Only the selected page crosses the wire. Completed history follows active work. */
function present(graph: TaskProjection, pages: ActivePages, viewer?: Viewer): WebTasksPayload {
  const { document, summary, preview, generation } = graph;
  const snapshot = { rev: document.rev, summary, preview, generation, capabilities };
  const cursor = viewer?.continuation;
  const history = cursor?.startsWith('h:') ? cursor.split(':') : undefined;
  const active = pages.page(document.tasks, history ? undefined : cursor);
  const finished = document.tasks.filter((t) => t.status === 'completed').reverse();
  const count = finished.length + active.total;
  const activePages = active.total ? active.pages : 0;
  const historyPages = Math.ceil(finished.length / PAGE_SIZE);
  const historyAt = history && history[1] === String(document.rev) ? Number(history[2]) : 0;
  const stale = !!history && (!Number.isSafeInteger(historyAt) || historyAt < 1 || historyAt > historyPages);
  const refreshed = active.refreshed || stale;
  const past = stale || !historyAt ? Number(!activePages) : historyAt;
  const page = past ? activePages + past : active.page;
  const historyCursor = (index: number) => 'h:' + document.rev + ':' + index;
  let previous = active.previous;
  let next = active.continuation;
  let visible = document.tasks;
  if (count > PAGE_SIZE && past) {
    visible = finished.slice((past - 1) * PAGE_SIZE, past * PAGE_SIZE);
    if (past > 1) previous = historyCursor(past - 1);
    else if (activePages > 1) previous = active.continuation!.split(':')[0] + ':' + activePages;
    else if (activePages) previous = 'first';
    next = past < historyPages ? historyCursor(past + 1) : undefined;
  } else if (count > PAGE_SIZE) {
    visible = active.tasks.map((t) => graph.byId.get(t.id)!);
    if (!next && historyPages) next = historyCursor(1);
  }
  const blockers = new Map(active.tasks.map((t) => [t.id, t.blockedBy ?? []]));
  const tasks: WebTask[] = visible.flatMap((task) => {
    const row = graph.byId.get(task.id);
    if (!row) return [];
    return [webTask(row, blockers.get(task.id) ?? task.blockedBy ?? [], 'legacy')];
  });
  if (count <= PAGE_SIZE && !refreshed) return { tasks, ...snapshot };
  return {
    tasks,
    ...snapshot,
    paging: {
      active: active.total,
      blocked: active.blocked,
      page: count <= PAGE_SIZE ? 1 : page,
      pages: count <= PAGE_SIZE ? 1 : activePages + historyPages,
      offPage: count - tasks.length,
      generation: viewer?.generation ?? generation,
      sequence: viewer?.sequence ?? 0,
      ...(previous && count > PAGE_SIZE ? { previous } : {}),
      ...(next && count > PAGE_SIZE ? { next } : {}),
      ...(refreshed ? { refreshed: true } : {}),
    },
  };
}

/** Publishes each managed session's durable task graph and follows direct session commits. */
export function createTasksChannel(options: TasksChannelOptions): PoHubChannel {
  const viewers = new Map<string, Map<string, Viewer>>();
  let request: NonNullable<PoHubChannel['receive']> | undefined;
  return {
    frameType: TASKS_CHANNEL_TYPE,
    perConnection: true,
    receive(scope, input, connection) {
      request?.(scope, input, connection);
    },
    disconnected(connection) {
      for (const connections of viewers.values()) connections.delete(connection.connectionId);
    },
    start(host) {
      const sessionPath = (scope: PoHubSessionScope, root: string) =>
        resolveStorePath(
          options.path,
          scope.cwd,
          host.homeDirectory ? { ...scope.environment, HOME: host.homeDirectory } : scope.environment,
          root,
        );
      const stores = new Map<
        string,
        {
          pages: ActivePages;
          project: ReturnType<typeof taskProjectionCache>;
          refreshing?: boolean;
          commits: number;
          store: TaskStoreSource;
          unsubscribe: () => void;
          ready: boolean;
          latest?: TaskProjection;
          unreadable: boolean;
        }
      >();
      let closed = false;
      const open = async (scope: PoHubSessionScope): Promise<void> => {
        if (closed || stores.has(scope.sessionId)) return;
        let store = options.storeFor?.(scope);
        if (store === undefined) {
          if (scope.environment === undefined)
            throw new Error(`Task channel requires an admitted environment for session '${scope.sessionId}'.`);
          store = new TaskStore({
            path: options.path,
            fileSystem: options.fileSystem,
            homeDirectory: host.homeDirectory,
            cwd: scope.cwd,
            env: scope.environment,
            storePath: sessionPath(scope, resolveSessionKey(scope.sessionId, scope.environment)),
          });
        }
        const source = {
          store,
          pages: new ActivePages(PAGE_SIZE),
          project: taskProjectionCache(),
          commits: 0,
          unsubscribe: () => undefined as void,
          ready: false,
          latest: undefined as TaskProjection | undefined,
          unreadable: false,
        };
        stores.set(scope.sessionId, source);
        try {
          await store.readAsync(undefined, () => {
            source.unreadable = true;
          });
        } catch (error) {
          if (stores.get(scope.sessionId) === source) close(scope.sessionId);
          throw error;
        }
        if (closed || stores.get(scope.sessionId) !== source) return;
        source.ready = true;
        source.unsubscribe = host.directEvents.subscribe(
          TASKS_CHANNEL_TYPE,
          scope.sessionId,
          (payload) => {
            const current = stores.get(scope.sessionId);
            if (current !== source) return;
            if (isSessionGraph(payload)) {
              current.project = payload.project;
              payload = payload.document;
              if (payload === undefined) {
                current.commits++;
                current.unreadable = true;
                host.publish(scope.sessionId, UNAVAILABLE);
                return;
              }
            }
            if (!isTaskDocument(payload)) return;
            current.commits++;
            current.latest = current.project(payload);
            current.unreadable = false;
            host.publish(scope.sessionId, present(current.latest, current.pages));
          },
          { replayLatest: true },
        );
        if (source.commits) return;
        if (source.unreadable) host.publish(scope.sessionId, UNAVAILABLE);
        else {
          source.latest = source.project(store.snapshot);
          host.publish(scope.sessionId, present(source.latest, source.pages));
        }
      };
      const requestOpen = (scope: PoHubSessionScope): void => {
        void open(scope).catch((error: unknown) => {
          host.onNotice(`Could not open task store for session '${scope.sessionId}': ${String(error)}`);
        });
      };
      const close = (sessionId: string): void => {
        const source = stores.get(sessionId);
        if (!source) return;
        source.unsubscribe();
        source.store.dispose();
        stores.delete(sessionId);
        viewers.delete(sessionId);
      };
      request = (scope, input, { connectionId }) => {
        if (!connectionId || !input || typeof input !== 'object') return;
        const current = stores.get(scope.sessionId);
        if (!current?.ready) return;
        const connections = viewers.get(scope.sessionId) ?? new Map<string, Viewer>();
        const prior = connections.get(connectionId);
        if ('action' in input) {
          if (
            input.action !== 'refresh' ||
            !('requestId' in input) ||
            typeof input.requestId !== 'string' ||
            !input.requestId.trim() ||
            input.requestId.length > 128
          )
            return;
          const viewer = prior ?? { sequence: 0, generation: crypto.randomUUID() };
          viewer.pending = input.requestId;
          connections.set(connectionId, viewer);
          viewers.set(scope.sessionId, connections);
          if (current.refreshing) return;
          const before = current.commits;
          current.refreshing = true;
          void (async () => {
            let failed = false;
            let read: TaskDocument | undefined;
            try {
              read = await current.store.readAsync(
                () => false,
                () => {
                  failed = true;
                },
              );
            } catch (error) {
              host.onNotice('Task refresh failed: ' + (error instanceof Error ? error.name : 'unknown error'));
              failed = true;
            }
            if (stores.get(scope.sessionId) !== current) return;
            if (current.commits === before) {
              current.unreadable = failed;
              if (!failed && read) current.latest = current.project(read);
            }
            for (const v of connections.values())
              if (v.pending) {
                v.receipt = v.pending;
                delete v.pending;
              }
            current.refreshing = false;
            host.publish(
              scope.sessionId,
              current.unreadable || !current.latest ? UNAVAILABLE : present(current.latest, current.pages),
            );
          })();
          return;
        }
        if (
          !('continuation' in input) ||
          typeof input.continuation !== 'string' ||
          input.continuation.length > 96 ||
          !('sequence' in input) ||
          !('generation' in input)
        )
          return;
        if (current.unreadable || !current.latest) return;
        if (!prior || input.generation !== prior.generation || input.sequence !== prior.sequence) return;
        const doc = current.latest;
        const displayed = present(doc, current.pages, prior);

        const cursor = input.continuation;
        const valid = cursor === displayed.paging?.next || cursor === displayed.paging?.previous;
        const viewer: Viewer = {
          generation: prior.generation,
          ...(prior.pending ? { pending: prior.pending } : {}),
          ...(prior.receipt ? { receipt: prior.receipt } : {}),
          sequence: input.sequence + 1,
          ...(valid && cursor === 'first' ? {} : { continuation: valid ? cursor : 'expired' }),
        };
        connections.set(connectionId, viewer);
        viewers.set(scope.sessionId, connections);
        const response = present(doc, current.pages, viewer);
        if (!host.publishToConnection?.(connectionId, scope.sessionId, response))
          host.publish(scope.sessionId, present(doc, current.pages));
      };
      for (const scope of host.sessions()) requestOpen(scope);

      const source: PoHubChannelSource = {
        homeFor(scope): HomeProjection {
          const source = stores.get(scope.sessionId);
          const document = source?.ready && !source.unreadable ? source.latest?.document : undefined;
          if (!document) return { coverage: 'unavailable', entities: [] };
          const root = resolveSessionKey(scope.sessionId, scope.environment ?? {});
          const path = sessionPath(scope, root);
          const graph = sha256(path);
          // Home authorizes every owner on each entity. Never trim that set: if it cannot
          // fit the 64 related-session slots the entire shared graph must stay private.
          const refs = new Set([root]);
          for (const candidate of host.sessions()) {
            const candidateRoot = resolveSessionKey(candidate.sessionId, candidate.environment ?? {});
            if (sessionPath(candidate, candidateRoot) === path) refs.add(candidate.sessionId);
            if (refs.size > 65) return { coverage: 'partial', entities: [] };
          }
          const unresolved = new Set<number>();
          for (const task of document.tasks) {
            if (task.delegation?.sessionId) refs.add(task.delegation.sessionId);
            if (refs.size > 65) return { coverage: 'partial', entities: [] };
            if (task.status !== 'deleted' && task.status !== 'completed') unresolved.add(task.id);
          }
          const relatedSessionIds = [...refs].filter((id) => id !== root);
          type Row = { task: TaskDocument['tasks'][number]; kind: HomeProjection['entities'][number]['kind'] };
          const attention: Row[] = [];
          const recent: Row[] = [];
          let total = 0;
          for (const task of document.tasks) {
            if (task.status === 'deleted') continue;
            total++;
            const kind =
              task.status === 'failed'
                ? 'failure'
                : task.status === 'completed'
                  ? 'completed'
                  : task.blockedBy?.some((id) => unresolved.has(id))
                    ? 'blocked'
                    : task.status === 'in_progress'
                      ? 'running'
                      : 'queued';
            const bucket = kind === 'failure' || kind === 'blocked' ? attention : recent;
            if (bucket.length < HOME_ENTITY_LIMIT) bucket.push({ task, kind });
          }
          return {
            coverage: total > HOME_ENTITY_LIMIT ? 'partial' : 'ready',
            entities: attention
              .concat(recent)
              .slice(0, HOME_ENTITY_LIMIT)
              .map(({ task, kind }) => ({
                id: `${graph}:${task.id}:${task.createdAt ?? ''}`,
                kind,
                // No detail: a task's description is its brief for whoever does it, not its state.
                title: (task.subject.trim() || 'Task').slice(0, 160),
                updatedAt: task.updatedAt ?? task.createdAt ?? new Date(0).toISOString(),
                sessionId: root,
                relatedSessionIds,
              })),
          };
        },
        payloadFor(scope, connection) {
          requestOpen(scope);
          const source = stores.get(scope.sessionId);
          if (!source?.ready) return undefined;

          // A reconnect must not inherit a previous connection's sequence fence.
          if (connection) {
            const connections = viewers.get(scope.sessionId) ?? new Map<string, Viewer>();
            if (!connections.has(connection.connectionId))
              connections.set(connection.connectionId, { sequence: 0, generation: crypto.randomUUID() });
            viewers.set(scope.sessionId, connections);
          }
          const viewer = connection ? viewers.get(scope.sessionId)?.get(connection.connectionId) : undefined;
          const payload =
            source.unreadable || !source.latest ? UNAVAILABLE : present(source.latest, source.pages, viewer);
          if (!viewer?.receipt) return payload;
          const refreshRequestId = viewer.receipt;
          delete viewer.receipt;
          return { ...payload, refreshRequestId };
        },
        sessionAdded: requestOpen,
        sessionRemoved: close,
        close() {
          closed = true;
          request = undefined;
          for (const sessionId of stores.keys()) close(sessionId);
        },
      };
      return source;
    },
  };
}

export default createTasksChannel;
