import { createSession } from '@agimon-ai/po-agent';
import { createHeadlessHub, type HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHostOptions } from '@agimon-ai/po-core/headlessSessionHost';
import {
  BACKGROUND_CONTEXT,
  initializeSessionIdentity,
  SessionIdentityDoc,
  SessionMetadataDoc,
} from '@agimon-ai/po-core/platform';
import { createDirectHarnessRuntime } from '@agimon-ai/po-core/server';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import { sessionAttachmentRoot, writeSessionAttachment } from '@agimon-ai/po-session/attachments';
import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import { createModels } from '@earendil-works/pi-ai';
import { DurableObject } from 'cloudflare:workers';
import { Effect, Path } from 'effect';

import { DurableObjectDatabase } from '../../../src/composition/durableObjectDatabase';
import { createDurableObjectPlatform } from '../../../src/composition/platform';

interface Env {
  PROBE: DurableObjectNamespace;
}

// A recording stand-in for the Durable session adapter: the hub may only use Po domain operations, so any raw
// `session`, `harness` or `lane` handle access throws and fails the lifecycle route.
function recordingRuntime(calls: string[]) {
  const record =
    <T>(name: string, value: T) =>
    async () => {
      calls.push(name);
      return value;
    };
  const runtime = {
    exited: new Promise<number>(() => {}),
    conversationId: 'fixture-conversation',
    readSessionMetadata: record('readSessionMetadata', {}),
    updateSessionMetadata: record('updateSessionMetadata', undefined),
    readSessionIdentity: record('readSessionIdentity', undefined),
    readAgentSelection: record('readAgentSelection', {}),
    hasHeadMarker: record('hasHeadMarker', false),
    setName: record('setName', undefined),
    setGroups: record('setGroups', undefined),
    setAssistant: record('setAssistant', undefined),
    abandonChildRun: record('abandonChildRun', undefined),
  };
  return new Proxy(runtime, {
    get(target, key, receiver) {
      if (key === 'session' || key === 'harness' || key === 'lane')
        throw new Error(`The hub reached through to the raw Durable ${key} handle.`);
      return Reflect.get(target, key, receiver);
    },
  });
}

// A Durable Object that only wraps the real Durable Object platform's session storage, so the tests see
// exactly what a Po session object sees. Every route answers JSON; a refusal is a 404 with the message.
export class SessionStorageProbe extends DurableObject<Env> {
  readonly #platform;
  readonly #path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
  #hub?: HeadlessHub;
  #releaseGate?: () => void;
  #builds = 0;
  readonly #calls: string[] = [];

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.#platform = createDurableObjectPlatform({ storage: state.storage, objectId: state.id.toString() });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = url.searchParams.get('id') ?? undefined;
    const parent = url.searchParams.get('parent') ?? undefined;
    const name = url.searchParams.get('name') ?? undefined;
    const existing = url.searchParams.get('existing') === '1';
    try {
      switch (url.pathname) {
        case '/attachment-root':
          return Response.json(
            sessionAttachmentRoot('session', {
              path: this.#path,
              environment: {},
              homeDirectory: this.#platform.homeDirectory,
            }),
          );
        case '/attachment-write':
          return Response.json(
            await writeSessionAttachment(
              'session',
              'file',
              new Uint8Array(),
              { path: this.#path, environment: {}, homeDirectory: this.#platform.homeDirectory },
              undefined,
            ),
          );
        case '/lifecycle-start': {
          this.#hub ??= createHeadlessHub({
            platform: this.#platform,
            manager: {
              create: async (options: HeadlessSessionHostOptions) => {
                this.#builds += 1;
                await options.admitStartup?.();
                return {
                  runtime: recordingRuntime(this.#calls),
                  onPresentationFrame: () => () => {},
                };
              },
              closeSession: async () => {},
            } as never,
            readGitStatus: async () => undefined,
          });
          const attempt = this.#hub.lifecycle.begin(id ?? 'main', 'wake');
          this.#hub.lifecycle.sessionView(attempt).registerGate(
            'fixture',
            () =>
              new Promise<void>((resolve) => {
                this.#releaseGate = resolve;
              }),
          );
          await this.#hub.create(
            { sessionId: attempt.sessionId, sessionName: 'Fixture', cwd: '/workspace' } as never,
            attempt,
          );
          return Response.json({ state: this.#hub.lifecycle.snapshot(attempt.sessionId)?.state, builds: this.#builds });
        }
        case '/lifecycle-state':
          return Response.json({
            state: this.#hub?.lifecycle.snapshot(id ?? 'main')?.state ?? null,
            builds: this.#builds,
            calls: this.#calls,
          });
        case '/lifecycle-release':
          this.#releaseGate?.();
          return Response.json({ released: true });
        case '/lifecycle-stop':
          await this.#hub?.closeSession(id ?? 'main', { keepDormant: true });
          return Response.json({ state: this.#hub?.lifecycle.snapshot(id ?? 'main')?.state });
        case '/custom-once': {
          const runtime = await createDirectHarnessRuntime({
            platform: this.#platform,
            sessionId: id,
            resume: existing,
            cwd: '/workspace',
            models: createModels(),
          });
          try {
            const entryId = await runtime.appendCustomEntryOnce('task-notice', { content: name }, 'notice-1');
            const { entries } = await runtime.readEntries();
            return Response.json({
              entryId,
              copies: entries.filter((entry) => entry.type === 'custom' && entry.customType === 'task-notice').length,
              inputs: entries.filter((entry) => entry.type === 'message').length,
            });
          } finally {
            await runtime.dispose();
          }
        }
        case '/open': {
          const handle = await this.#platform.sessions.open(
            { sessionId: id, parentSessionId: parent, existing },
            BACKGROUND_CONTEXT,
          );
          try {
            if (name !== undefined) {
              const session = createSession(handle.storage);
              await session.commit(async (tx) => {
                (await tx.doc(SessionMetadataDoc)).name = name;
              }, BACKGROUND_CONTEXT);
            }
          } finally {
            await handle.release(BACKGROUND_CONTEXT);
          }
          return Response.json({ opened: true });
        }
        case '/read': {
          const session = createSession(await this.#platform.sessions.openReadOnly(id ?? '', BACKGROUND_CONTEXT));
          try {
            const identity = await session.snapshot(SessionIdentityDoc, BACKGROUND_CONTEXT);
            const metadata = await session.snapshot(SessionMetadataDoc, BACKGROUND_CONTEXT);
            return Response.json({ identity, name: metadata?.name ?? '' });
          } finally {
            await session.close(BACKGROUND_CONTEXT);
          }
        }
        case '/list':
          return Response.json(await this.#platform.sessions.list(BACKGROUND_CONTEXT));
        case '/tables':
          return Response.json(
            this.ctx.storage.sql
              .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
              .toArray()
              .map((row) => row.name),
          );
        case '/legacy-seed': {
          // The primary session exactly as storage held it before child sessions: unprefixed tables, one identity.
          const session = createSession(await SqliteStorage.open(new DurableObjectDatabase(this.ctx.storage)));
          try {
            await initializeSessionIdentity(session, { id: id ?? '', existing: false }, BACKGROUND_CONTEXT);
            await session.commit(async (tx) => {
              (await tx.doc(SessionMetadataDoc)).name = name ?? '';
            }, BACKGROUND_CONTEXT);
          } finally {
            await session.close(BACKGROUND_CONTEXT);
          }
          return Response.json({ seeded: true });
        }
        case '/submissions-bulk': {
          // Counts the SQL statements one bulk submission read costs on Durable Object SQLite.
          let queries = 0;
          const bound = <T extends object>(target: T, key: string | symbol) => {
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          };
          const sql = new Proxy(this.ctx.storage.sql, {
            get: (target, key) =>
              key === 'exec'
                ? (...args: Parameters<Sql['exec']>) => (queries++, target.exec(...args))
                : bound(target, key),
          });
          const durable = new Proxy(this.ctx.storage, {
            get: (target, key) => (key === 'sql' ? sql : bound(target, key)),
          });
          const storage = await SqliteStorage.open(new DurableObjectDatabase(durable), { prefix: 'pbulk_' });
          try {
            const [a, b] = await createSession(storage).commit(async (tx) => {
              const { id: conversationId } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
              const create = async (requestId: string) =>
                (await tx.createSubmission({ conversationId, requestId, type: 'input', status: 'queued' } as never)).id;
              return [await create('a'), await create('b')];
            }, BACKGROUND_CONTEXT);
            queries = 0;
            const records = await storage.submissions([b!, 999_999 as never, a!, b!], BACKGROUND_CONTEXT);
            return Response.json({ requestIds: records.map((record) => record?.requestId ?? null), queries });
          } finally {
            await storage.close(BACKGROUND_CONTEXT);
          }
        }
        default:
          return Response.json({ error: 'unknown route' }, { status: 404 });
      }
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 404 });
    }
  }
}

type Sql = DurableObjectState['storage']['sql'];

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const object = new URL(request.url).searchParams.get('object') ?? 'default';
    const body = request.method === 'GET' ? undefined : await request.text();
    const response = await env.PROBE.get(env.PROBE.idFromName(object)).fetch(request.url, {
      method: request.method,
      body,
    });
    return new Response(await response.text(), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  },
};

// workerd requires the default entry.
export default worker;
