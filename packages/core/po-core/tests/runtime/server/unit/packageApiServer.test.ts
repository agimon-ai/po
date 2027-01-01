import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { OperationCancelledError } from '@agimon-ai/po-logsink/telemetry/core';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type PoHubSessionCreateRequest,
  type PoHubSessionService,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '../../../../src/exports/hubChannel';
import type { PoApi, PoApiContext } from '../../../../src/exports/packageApi';
import { createPoPluginRegistry, definePoPluginMethod } from '../../../../src/exports/pluginProtocol';
import { createPoServerHost, PoServerScope } from '../../../../src/exports/serverPlugin';
import type { PoEffectServerPlugin } from '../../../../src/extensions/effectServerPlugin';
import { PoHeadlessHost } from '../../../../src/schemas/headless';
import {
  PO_PROFILE_LAUNCH_GRANTS_CONTRACT,
  type PoProfileLaunchGrantsService,
} from '../../../../src/schemas/profileLaunchGrants';
import {
  COMPLETION_SPAN_MIN_BYTES,
  COMPLETION_SPAN_MIN_DURATION_MS,
  serveSessionApis,
  type PackageApiServer,
} from '../../../../src/server/packageApiServer';
import { PO_FILE_ACCESS_CONTRACT } from '../../../../src/services/fileAccess';
import type { ServerTelemetry } from '../../../../src/services/serverTelemetry';
import { PO_SESSION_TEMP_DIR, prepareSessionEnvironment } from '../../../../src/services/sessionFiles';
import { scopePlugin } from '../../../support/effectPlugin';

const SESSION_ID = 's1';
let cleanups: Array<() => Promise<void> | void> = [];

const requiredSessionCapabilities = {
  environment: {},
  directEvents: {
    publish: () => undefined,
    subscribe: () => () => undefined,
    close: () => undefined,
  },
};

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  cleanups = [];
});

async function request(
  server: PackageApiServer,
  requestPath: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const response = await server.request(new Request(`http://po.local${requestPath}`, { headers }));
  return { status: response.status, body: await response.text() };
}

/** An API that reports what it was started with and what path it was handed. */
function echoApi(basePath: string, seen?: { context?: PoApiContext }): PoApi {
  return {
    basePath,
    start(context) {
      if (seen) seen.context = context;
      return {
        fetch: (incoming) => Response.json({ basePath, path: new URL(incoming.url).pathname }),
        close: () => undefined,
      };
    },
  };
}

/** An API that says which level answered it. */
function levelApi(basePath: string, level: string): PoApi {
  return {
    basePath,
    start: () => ({
      fetch: (incoming) => Response.json({ level, path: new URL(incoming.url).pathname }),
      close: () => undefined,
    }),
  };
}

/** A served hub level mounting `apis`, as the hub serves its global and workspace levels. */
async function servedLevel(level: 'host' | 'workspace', parent: PoServerScope | undefined, apis: readonly string[]) {
  const scope = await PoServerScope.open(level, parent);
  const host = createPoServerHost({ scope: level, context: { scope: level, onNotice: () => undefined } });
  for (const basePath of apis) host.registerApi(levelApi(basePath, level));
  await scope.serve({ host, platform: createNodePlatform() });
  cleanups.push(async () => {
    await scope.dispose();
    host.dispose();
  });
  return scope;
}

it('passes the admitted member separately from caller headers through session API dispatch', async () => {
  const server = await serveSessionApis({
    platform: createNodePlatform(),
    ...requiredSessionCapabilities,
    sessionId: SESSION_ID,
    cwd: '/repo',
    apis: [
      {
        basePath: 'member-proof',
        start: () => ({
          fetch: (_request, member) => Response.json({ member }),
          close: () => undefined,
        }),
      },
    ],
    onNotice: () => undefined,
  });
  cleanups.push(() => server.close());
  const incoming = () =>
    new Request('http://po.local/api/plugins/member-proof/launch', {
      headers: { 'x-po-api-caller-federation': JSON.stringify({ principal: { subject: 'claim' } }) },
    });
  const admitted = { issuer: 'https://po.test', subject: 'verified', org: 'org' };
  expect(await (await server.request(incoming())).json()).toEqual({});
  expect(await (await server.request(incoming(), admitted)).json()).toEqual({ member: admitted });
});
describe('an API the session does not serve itself', () => {
  const answer = async (server: PackageApiServer, basePath: string) =>
    (await server.request(new Request(`http://po.local/api/plugins/${basePath}/x`))).json();

  it('answers from the session first, then from the nearest level above that serves the API', async () => {
    const global = await servedLevel('host', undefined, ['voice', 'shared']);
    const workspace = await servedLevel('workspace', global, ['shared', 'tasks']);
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      parentScope: workspace,
      apis: [levelApi('tasks', 'session')],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect(await answer(server, 'tasks')).toEqual({ level: 'session', path: '/x' });
    expect(await answer(server, 'shared')).toEqual({ level: 'workspace', path: '/x' });
    expect(await answer(server, 'voice')).toEqual({ level: 'host', path: '/x' });
    // A miss everywhere keeps the session's own answer, which clients read to tell an API is absent.
    const missing = await server.request(new Request('http://po.local/api/plugins/computer-use/x'));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "No API 'computer-use' in this session." });
  });

  it.each([false, true])('builds activation phase payloads only when debug enabled: %s', async (debug) => {
    const events: string[] = [];
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      preparePackages: async () => {},
      telemetry: {
        recordTrace: async () => undefined,
        recordDebug: async (name, fields) => {
          if (name === 'po_server.session_activation_phase' && fields?.session_id === SESSION_ID)
            events.push(String(fields.phase));
        },
        recordEvent: async () => undefined,
        recordWarning: async () => undefined,
        recordError: async () => undefined,
        isLevelEnabled: (level) => level !== 'debug' || debug,
        flush: async () => undefined,
        shutdown: async () => undefined,
        runInSpan: async (_name, _attributes, callback) => callback(),
      },
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    await server.reconcile!([], []);
    expect(events).toEqual(
      debug
        ? ['session_scope', 'package_preparation', 'package_admission', 'package_mounts', 'package_activation']
        : [],
    );
  });

  it('keeps an empty session available for coordinated publication after activation', async () => {
    const coordinator = { onScopeMutation: vi.fn(async () => undefined) };
    const register = vi.spyOn(PoServerScope.prototype, 'setPublicationCoordinator');
    try {
      const server = await serveSessionApis({
        platform: createNodePlatform(),
        ...requiredSessionCapabilities,
        sessionId: SESSION_ID,
        cwd: '/repo',
        apis: [],
        publicationCoordinator: coordinator,
        activatePackages: async () => {
          expect(register).not.toHaveBeenCalled();
        },
        onNotice: () => undefined,
      });
      cleanups.push(() => server.close());
      expect(register).toHaveBeenCalledWith(coordinator);
      expect(await server.reconcile!([], [])).toMatchObject({ outcomes: [] });
    } finally {
      register.mockRestore();
    }
  });

  it('removes a deferred-only package before a later selection can activate it', async () => {
    let session: PoServerScope | undefined;
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      preparePackages: async (scope) => {
        session = scope;
        await scope.bind(PoHeadlessHost, {
          forOwner() {
            return this;
          },
        } as never);
      },
      packages: [
        {
          initiallyEligible: false,
          retained: true,
          declaration: {
            packageName: 'runner',
            entry: './src/exports/extensions/server.ts',
            module: './modules/runner.mjs',
            scopes: ['session'],
            owners: [{ preset: 'coding', layer: 'tools' }],
            required: false,
          },
          plugin: scopePlugin('runner'),
        },
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    expect(session!.outcomes(['runner'])).toMatchObject([{ status: 'deferred' }]);
    expect(await server.reconcile!([], [])).toMatchObject({
      removed: ['runner'],
      outcomes: [{ packageName: 'runner', status: 'removed' }],
    });
    expect(session!.installDeferred({ preset: 'coding', activeLayers: ['tools'] })).toBeUndefined();
  });

  it('reports borrowed session packages separately from failed replacements', async () => {
    const parent = await servedLevel('host', undefined, []);
    const build = () => scopePlugin('shared', undefined, { level: ['host', 'session'] });
    await parent.install([build()], {});
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      parentScope: parent,
      apis: [],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    const requested = build();
    const result = await server.reconcile!([requested], ['shared']);
    expect(result).toMatchObject({
      installed: ['shared'],
      removed: [],
      failed: [],
      borrowed: ['shared'],
      outcomes: [{ packageName: 'shared', status: 'borrowed' }],
    });
    const replacement = await server.reconcile!([requested], ['shared']);
    expect(replacement.borrowed).toBeUndefined();
    expect(replacement.outcomes).toMatchObject([
      { packageName: 'shared', status: 'failed_kept_previous', previous: 'restored' },
    ]);
    expect(replacement.failed).toMatchObject([{ packageName: 'shared', previous: 'restored' }]);
  });

  it('still answers from above when the session mounts nothing of its own', async () => {
    const global = await servedLevel('host', undefined, ['voice']);
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      parentScope: global,
      apis: [],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect(await answer(server, 'voice')).toEqual({ level: 'host', path: '/x' });
  });
});

describe('serving a session package APIs', () => {
  it('uses the execution host session root rather than an inherited parent root', async () => {
    const platform = createNodePlatform();
    const environment = { PO_SESSION_TEMP_DIR: '/parent-session', PO_TEMP_DIR: '/private-staging' };
    const expected = await prepareSessionEnvironment({ platform, sessionId: 'api-temp-child', environment });
    const seen: { context?: PoApiContext } = {};
    const server = await serveSessionApis({
      ...requiredSessionCapabilities,
      platform,
      environment,
      sessionId: 'api-temp-child',
      cwd: '/repo',
      apis: [echoApi('files', seen)],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    expect(seen.context?.homeDirectory).toBe(platform.homeDirectory);
    expect(seen.context?.environment).toEqual(expected);
    expect(seen.context?.environment?.[PO_SESSION_TEMP_DIR]).not.toBe('/parent-session');
    expect(seen.context?.environment?.PO_TEMP_DIR).toBe('/private-staging');
  });

  it('opens the session, workspace and temp folders, plus any folder an extension registers', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-access-')));
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
    const folder = (name: string) => {
      const directory = path.join(base, name);
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, `${name}.txt`), name);
      return directory;
    };
    const cwd = folder('session');
    const workspaceRoot = folder('workspace');
    const artifacts = folder('artifacts');
    const outside = folder('outside');
    const seen: { context?: PoApiContext } = {};
    let closeArtifacts: (() => void) | undefined;
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: 'file-access',
      cwd,
      workspaceRoot,
      apis: [echoApi('echo', seen)],
      // An extension opens the folder it created, as po-artifact does for its artifacts.
      preparePackages: async (root) => {
        closeArtifacts = root.resolve(PO_FILE_ACCESS_CONTRACT)?.register(artifacts);
      },
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    const temp = seen.context!.environment![PO_SESSION_TEMP_DIR]!;
    fs.writeFileSync(path.join(temp, 'temp.txt'), 'temp');
    cleanups.push(() => fs.rmSync(path.join(temp, 'temp.txt'), { force: true }));
    const read = (file: string) => request(server, `/api/plugins/session-files/?path=${encodeURIComponent(file)}`);

    expect(await read('session.txt')).toEqual({ status: 200, body: 'session' });
    expect(await read(path.join(workspaceRoot, 'workspace.txt'))).toEqual({ status: 200, body: 'workspace' });
    expect(await read(path.join(temp, 'temp.txt'))).toEqual({ status: 200, body: 'temp' });
    expect(await read(path.join(artifacts, 'artifacts.txt'))).toEqual({ status: 200, body: 'artifacts' });
    expect((await read(path.join(outside, 'outside.txt'))).status).toBe(403);
    closeArtifacts?.();
    expect((await read(path.join(artifacts, 'artifacts.txt'))).status).toBe(403);
  });

  it('dispatches directly under each package base path', async () => {
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [echoApi('runner'), echoApi('other')],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    // The mount prefix is stripped, so a package declares routes relative to itself.
    expect(await request(server, '/api/plugins/runner/runners/r1/log')).toEqual({
      status: 200,
      body: JSON.stringify({ basePath: 'runner', path: '/runners/r1/log' }),
    });
    expect(JSON.parse((await request(server, '/api/plugins/other/x')).body)).toMatchObject({
      basePath: 'other',
    });
  });

  it('tells an API which session it is serving', async () => {
    const seen: { context?: PoApiContext } = {};
    const mediaArbitration: NonNullable<PoApiContext['mediaArbitration']> = {
      register: () => () => undefined,
      available: () => true,
    };
    const peerAgents: NonNullable<PoApiContext['peerAgents']> = {
      register: () => () => undefined,
      get: () => undefined,
    };
    const requestApi: NonNullable<PoApiContext['requestApi']> = vi.fn(async (mount, basePath, incoming) =>
      Response.json({ mount, basePath, path: new URL(incoming.url).pathname }),
    );
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      internalToken: 'agent-only-token',
      hubToken: 'hub-only-token',
      mediaArbitration,
      peerAgents,
      requestApi,
      apis: [echoApi('runner', seen)],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect(seen.context).toMatchObject({
      scope: 'session',
      sessionId: SESSION_ID,
      cwd: '/repo',
      internalToken: 'agent-only-token',
      hubToken: 'hub-only-token',
    });
    expect(seen.context?.mediaArbitration).toBe(mediaArbitration);
    expect(seen.context?.peerAgents).toBe(peerAgents);
    expect(seen.context?.requestApi).toBe(requestApi);
    expect(
      await (
        await seen.context?.requestApi?.({ scope: 'host' }, 'voice', new Request('http://voice.test/status'))
      )?.json(),
    ).toEqual({ mount: { scope: 'host' }, basePath: 'voice', path: '/status' });
  });

  it('lets a session drive only its own children through the session service', async () => {
    const seen: { context?: PoApiContext } = {};
    const settled = Promise.resolve();
    const prompt = vi.fn(async () => ({ settled }));
    const abort = vi.fn(async () => undefined);
    const steer = vi.fn(async () => undefined);
    const release = vi.fn(async () => undefined);
    const state = { isIdle: false, hasPendingMessages: true };
    const readExecutionState = vi.fn(async () => state);
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      sessionService: {
        create: vi.fn(),
        close: vi.fn(async () => undefined),
        isLive: () => true,
        prompt,
        abort,
        steer,
        release,
        readExecutionState,
      },
      apis: [echoApi('runner', seen)],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    await expect(
      seen.context?.sessionService?.readExecutionState?.('child', { parentSessionId: 'someone-else' }),
    ).resolves.toBe(state);
    expect(readExecutionState).toHaveBeenCalledExactlyOnceWith('child', { parentSessionId: SESSION_ID });
    expect(prompt).not.toHaveBeenCalled();

    const receipt = await seen.context?.sessionService?.prompt?.('child', 'go', { parentSessionId: 'someone-else' });
    expect(receipt?.settled).toBe(settled);
    expect(prompt).toHaveBeenCalledWith('child', 'go', { parentSessionId: SESSION_ID });
    await seen.context?.sessionService?.abort?.('child');
    expect(abort).toHaveBeenCalledWith('child', { parentSessionId: SESSION_ID });
    await seen.context?.sessionService?.steer?.('child', 'narrow it down', { parentSessionId: 'someone-else' });
    expect(steer).toHaveBeenCalledWith('child', 'narrow it down', { parentSessionId: SESSION_ID });
    await seen.context?.sessionService?.release?.('child', { parentSessionId: 'someone-else' });
    expect(release).toHaveBeenCalledWith('child', { parentSessionId: SESSION_ID });
    await seen.context?.sessionService?.release?.('child', { parentSessionId: 'someone-else', onlyIfIdle: true });
    expect(release).toHaveBeenLastCalledWith('child', { parentSessionId: SESSION_ID, onlyIfIdle: true });
  });

  it('returns a closed 404 dispatcher when no package declares an API', async () => {
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect((await request(server, '/api/plugins/runner/x')).status).toBe(404);
  });

  it('answers 404 for a base path no package claims', async () => {
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [echoApi('runner')],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect((await request(server, '/api/plugins/absent/x')).status).toBe(404);
    expect((await request(server, '/elsewhere')).status).toBe(404);
  });

  it('contains an API that throws, and keeps serving the others', async () => {
    const notices: string[] = [];
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [
        {
          basePath: 'boom',
          start: () => ({
            fetch: () => {
              throw new Error('the package fell over');
            },
            close: () => undefined,
          }),
        },
        echoApi('runner'),
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());

    expect((await request(server, '/api/plugins/boom/x')).status).toBe(500);
    expect(notices.join('\n')).toMatch(/'boom' failed/u);
    expect((await request(server, '/api/plugins/runner/x')).status).toBe(200);
  });

  it.each([
    ['reason', 499],
    ['matching cancellation wrapper', 499],
    ['unrelated cancellation wrapper', 499],
    ['unrelated AbortError', 500],
  ])('classifies %s inside the span', async (kind, status) => {
    // An already aborted request returns 499 before the span or the handler runs.
    const controller = new AbortController();
    const notices: string[] = [];
    const failures: unknown[] = [];
    const telemetry: ServerTelemetry = {
      recordTrace: async () => undefined,
      recordDebug: async () => undefined,
      recordEvent: async () => undefined,
      recordWarning: async () => undefined,
      recordError: async () => undefined,
      isLevelEnabled: () => true,
      flush: async () => undefined,
      shutdown: async () => undefined,
      runInSpan: async (_name, _attributes, callback) => {
        try {
          return await callback();
        } catch (error) {
          failures.push(error);
          throw error;
        }
      },
    };
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      telemetry,
      apis: [
        {
          basePath: 'images',
          start: () => ({
            fetch: (incoming) => {
              controller.abort();
              if (kind === 'unrelated AbortError') throw new DOMException('unrelated', 'AbortError');
              if (kind === 'unrelated cancellation wrapper') throw new OperationCancelledError({ cause: new Error() });
              if (kind === 'matching cancellation wrapper')
                throw new OperationCancelledError({ cause: incoming.signal.reason });
              incoming.signal.throwIfAborted();
              return new Response();
            },
            close: () => undefined,
          }),
        },
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());
    const response = await server.request(
      new Request('http://po.local/api/plugins/images/artifacts', { signal: controller.signal }),
    );
    expect(controller.signal.aborted).toBe(true);
    expect(response.status).toBe(status);
    expect(failures).toHaveLength(status === 500 ? 1 : 0);
    expect(notices).toHaveLength(status === 500 ? 1 : 0);
    if (status === 500) expect(await response.json()).toEqual({ error: "The 'images' API failed." });
  });

  it('reports an API that will not start, and mounts the rest', async () => {
    const notices: string[] = [];
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [
        {
          basePath: 'bad',
          start: () => {
            throw new Error('nope');
          },
        },
        echoApi('runner'),
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());

    expect(notices.join('\n')).toMatch(/'bad' did not start/u);
    expect((await request(server, '/api/plugins/runner/x')).status).toBe(200);
  });

  // A fast success is fully described by the request span, so the completion span is skipped.
  // Emitting both per call made package API traffic 99.65% of all recorded spans.
  it('skips the completion span for a fast successful streamed body', async () => {
    const spans: string[] = [];
    const telemetry = {
      runInSpan: async <T>(name: string, _attributes: Record<string, unknown>, callback: () => Promise<T> | T) => {
        spans.push(name);
        return callback();
      },
    } as unknown as ServerTelemetry;
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      telemetry,
      apis: [
        {
          basePath: 'stream',
          start: () => ({
            fetch: () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('done'));
                    controller.close();
                  },
                }),
              ),
            close: () => undefined,
          }),
        },
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect(await request(server, '/api/plugins/stream/read')).toEqual({ status: 200, body: 'done' });
    expect(spans).toEqual(['po_server.package_api.request']);
  });

  it('parents each request span to its own validated traceparent and hands the handler that span', async () => {
    const parents: (string | undefined)[] = [];
    const telemetry = {
      runInSpan: async <T>(
        _name: string,
        _attributes: Record<string, unknown>,
        callback: (context?: { traceparent: string }) => Promise<T> | T,
        parent?: { traceparent: string },
      ) => {
        parents.push(parent?.traceparent);
        // The child keeps the parent's trace id, or opens a fresh one without a parent.
        const traceId = parent?.traceparent.split('-')[1] ?? 'f'.repeat(32);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return callback({ traceparent: `00-${traceId}-${'c'.repeat(16)}-01` });
      },
    } as unknown as ServerTelemetry;
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      telemetry,
      apis: [
        {
          basePath: 'trace',
          start: () => ({
            fetch: (incoming) => new Response(incoming.headers.get('traceparent') ?? 'none'),
            close: () => undefined,
          }),
        },
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    const a = `00-${'a'.repeat(32)}-${'1'.repeat(16)}-01`;
    const b = `00-${'b'.repeat(32)}-${'2'.repeat(16)}-01`;
    const [first, second] = await Promise.all([
      request(server, '/api/plugins/trace/x', { traceparent: a }),
      request(server, '/api/plugins/trace/x', { traceparent: b }),
    ]);
    expect(first.body).toBe(`00-${'a'.repeat(32)}-${'c'.repeat(16)}-01`);
    expect(second.body).toBe(`00-${'b'.repeat(32)}-${'c'.repeat(16)}-01`);
    for (const rejected of ['not-a-traceparent', `00-${'0'.repeat(32)}-${'1'.repeat(16)}-01`]) {
      parents.length = 0;
      await request(server, '/api/plugins/trace/x', { traceparent: rejected });
      expect(parents).toEqual([undefined]);
    }
  });

  // A long poll waits before its headers, so the wait is not a slow flush.
  it('skips the completion span for a long poll that answers empty', async () => {
    const spans: string[] = [];
    const telemetry = {
      runInSpan: async <T>(name: string, _attributes: Record<string, unknown>, callback: () => Promise<T> | T) => {
        spans.push(name);
        return callback();
      },
    } as unknown as ServerTelemetry;
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      telemetry,
      apis: [
        {
          basePath: 'poll',
          start: () => ({
            fetch: async () => {
              await new Promise((resolve) => setTimeout(resolve, COMPLETION_SPAN_MIN_DURATION_MS + 50));
              return new Response(null, { status: 204 });
            },
            close: () => undefined,
          }),
        },
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect((await request(server, '/api/plugins/poll/events')).status).toBe(204);
    expect(spans).toEqual(['po_server.package_api.request']);
  });
  // A failing status is exactly the case the completion span exists for: the request span ends
  // at headers and never learns the status code.
  it('records package API completion when the response fails', async () => {
    const spans: string[] = [];
    const attributes: Array<Record<string, unknown>> = [];
    const telemetry = {
      runInSpan: async <T>(name: string, spanAttributes: Record<string, unknown>, callback: () => Promise<T> | T) => {
        spans.push(name);
        attributes.push(spanAttributes);
        return callback();
      },
    } as unknown as ServerTelemetry;
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      telemetry,
      apis: [
        {
          basePath: 'stream',
          start: () => ({
            fetch: () => Response.json({ error: 'nope' }, { status: 503 }),
            close: () => undefined,
          }),
        },
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect((await request(server, '/api/plugins/stream/read')).status).toBe(503);
    expect(spans).toEqual(['po_server.package_api.request', 'po_server.package_api.complete']);
    expect(attributes.at(-1)).toMatchObject({ 'api.name': 'stream', 'api.operation': 'GET', status_code: 503 });
  });

  // Heap spikes follow large bodies, so a fast but large response still records its size.
  it('records package API completion with byte counts for a large response', async () => {
    const attributes: Array<Record<string, unknown>> = [];
    const telemetry = {
      runInSpan: async <T>(_name: string, spanAttributes: Record<string, unknown>, callback: () => Promise<T> | T) => {
        attributes.push(spanAttributes);
        return callback();
      },
    } as unknown as ServerTelemetry;
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      telemetry,
      apis: [
        {
          basePath: 'big',
          start: () => ({
            fetch: () =>
              new Response(new Uint8Array(COMPLETION_SPAN_MIN_BYTES), { headers: { 'content-type': 'image/png' } }),
            close: () => undefined,
          }),
        },
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect((await request(server, '/api/plugins/big/read')).status).toBe(200);
    expect(attributes.at(-1)).toMatchObject({
      response_bytes: COMPLETION_SPAN_MIN_BYTES,
      response_kind: 'image',
    });
  });

  it('closes in-process handlers idempotently', async () => {
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [echoApi('runner')],
      onNotice: () => undefined,
    });
    await server.close();
    await server.close();
  });
  it('serves an API a session server package registers', async () => {
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      packages: [
        scopePlugin('runner', (_scope, host) => {
          if (!host || host.scope !== 'session') return undefined;
          const registration = host.registerApi(echoApi('runner'));
          return () => registration.dispose();
        }),
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    const response = await request(server, '/api/plugins/runner/log');
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ path: '/log' });
  });
  it('reconciles session packages: adds new ones, removes undeclared ones, keeps a declared one that did not load', async () => {
    const registering = (name: string): PoEffectServerPlugin =>
      scopePlugin(name, (_scope, host) => {
        const registration = host.registerApi(echoApi(name));
        return () => registration.dispose();
      });
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      packages: [registering('old'), registering('unloadable')],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    const result = await server.reconcile!(
      [
        registering('new'),
        scopePlugin('broken', () => {
          throw new Error('boom');
        }),
      ],
      ['new', 'broken', 'unloadable'],
    );

    expect(result).toMatchObject({
      installed: ['unloadable', 'new'],
      removed: ['old'],
      failed: [{ packageName: 'broken' }],
    });
    expect(result.outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ packageName: 'new', status: 'installed' }),
        expect.objectContaining({ packageName: 'old', status: 'removed', generation: null }),
        expect.objectContaining({ packageName: 'broken', status: 'failed_initial', generation: null }),
      ]),
    );
    expect((await request(server, '/api/plugins/new/log')).status).toBe(200);
    expect((await request(server, '/api/plugins/unloadable/log')).status).toBe(200);
    expect((await request(server, '/api/plugins/old/log')).status).not.toBe(200);
  });
  it('refuses a session package that declares public routes', async () => {
    const notices: string[] = [];
    const start = vi.fn();
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      packages: [
        scopePlugin('browse', (_scope, host) => {
          const registration = host.registerApi({
            basePath: 'browse',
            publicRoutes: { paths: ['/extension'], authenticate: () => true },
            start,
          });
          return () => registration.dispose();
        }),
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());

    expect(start).not.toHaveBeenCalled();
    expect(notices).toContain("package API 'browse' is skipped: public routes are accepted at host scope only.");
    expect((await request(server, '/api/plugins/browse/extension')).status).toBe(404);
  });
  it('mounts a session package plugin method into the dispatch table it was given', async () => {
    const pluginRegistry = createPoPluginRegistry();
    const method = definePoPluginMethod({
      service: 'runner',
      method: 'control',
      scope: 'session',
      direction: 'client-to-server',
      input: Type.Object({ action: Type.String() }),
      output: Type.Object({ ok: Type.Boolean() }),
    });
    const notices: string[] = [];
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      pluginRegistry,
      preparePackages: async () => {},
      packages: [
        scopePlugin('runner', (_scope, host) => {
          if (!host || host.scope !== 'session') return undefined;
          const registration = host.registerMethod(method, () => ({ ok: true }));
          if (registration.mounted !== true) throw new Error('plugin method did not mount.');
          return () => registration.dispose();
        }),
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());

    expect(notices).toEqual([]);
    await expect(
      pluginRegistry.invoke(
        {
          mount: { scope: 'session', sessionId: SESSION_ID },
          service: 'runner',
          method: 'control',
          input: { action: 'start' },
        },
        'client-to-server',
      ),
    ).resolves.toEqual({ ok: true });
  });

  it('skips a session package plugin method when no dispatch table is supplied', async () => {
    const notices: string[] = [];
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      preparePackages: async () => {},
      packages: [
        scopePlugin('runner', (_scope, host) => {
          if (!host || host.scope !== 'session') return undefined;
          const registration = host.registerMethod(
            definePoPluginMethod({
              service: 'runner',
              method: 'control',
              scope: 'session',
              direction: 'client-to-server',
              input: Type.Object({ action: Type.String() }),
              output: Type.Object({ ok: Type.Boolean() }),
            }),
            () => ({ ok: true }),
          );
          if (registration.mounted !== true) throw new Error('plugin method did not mount.');
          return () => registration.dispose();
        }),
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());

    expect(notices).toContain("plugin method 'runner.control' is skipped: this host has no plugin dispatcher.");
    expect(notices.some((message) => message.includes('did not install'))).toBe(true);
  });

  it('installs an attributed server bundle package before serving its API', async () => {
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      packages: [
        {
          declaration: {
            packageName: 'runner',
            entry: './src/exports/extensions/server.ts',
            module: './modules/runner.mjs',
            scopes: ['session'] as const,
            owners: [{ preset: 'coding', layer: 'tools' }],
            required: false,
          },
          plugin: scopePlugin('runner', (_scope, host) => {
            if (!host || host.scope !== 'session') return undefined;
            const registration = host.registerApi(echoApi('runner'));
            return () => registration.dispose();
          }),
        },
      ],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect((await request(server, '/api/plugins/runner/log')).status).toBe(200);
  });

  it('keeps the legacy API as the first owner during dual registration', async () => {
    const notices: string[] = [];
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [echoApi('shared')],
      packages: [
        scopePlugin('shared', (_scope, host) => {
          if (!host) return undefined;
          const registration = host.registerApi({
            basePath: 'shared',
            start: () => ({ fetch: () => Response.json({ owner: 'package' }), close: () => undefined }),
          });
          return () => registration.dispose();
        }),
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());

    expect(JSON.parse((await request(server, '/api/plugins/shared/status')).body)).toMatchObject({
      basePath: 'shared',
    });
    expect(notices.join('\n')).toMatch(/another package already claims it/u);
  });

  it('isolates a throwing package and still serves a healthy sibling', async () => {
    const notices: string[] = [];
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      packages: [
        scopePlugin('broken', () => {
          throw new Error('package failed');
        }),
        scopePlugin('healthy', (_scope, host) => {
          if (!host) return undefined;
          const registration = host.registerApi(echoApi('healthy'));
          return () => registration.dispose();
        }),
      ],
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => server.close());

    expect(notices.join('\n')).toMatch(/server package 'broken' did not install.*package failed/u);
    expect((await request(server, '/api/plugins/healthy/status')).status).toBe(200);
  });

  it('closes package handlers and runs package disposers on shutdown', async () => {
    const handlerClose = vi.fn();
    const packageDispose = vi.fn();
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      packages: [
        scopePlugin('owned', (_scope, host) => {
          if (!host) return undefined;
          const registration = host.registerApi({
            basePath: 'owned',
            start: () => ({ fetch: () => Response.json({ ok: true }), close: handlerClose }),
          });
          return () => {
            packageDispose();
            registration.dispose();
          };
        }),
      ],
      onNotice: () => undefined,
    });
    await server.close();

    expect(packageDispose).toHaveBeenCalledOnce();
    expect(handlerClose).toHaveBeenCalledOnce();
  });

  it.each(['prepare', 'install', 'activation'])('quiesces before disposing after failed %s', async (phase) => {
    const order: string[] = [];
    const primary = new Error(phase);
    const cleanup = new Error('quiescence failed');
    const started = serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      preparePackages: async (scope) => {
        scope.own(() => {
          order.push('dispose');
        });
        if (phase === 'prepare') throw primary;
        if (phase === 'install') vi.spyOn(scope, 'install').mockRejectedValueOnce(primary);
      },
      activatePackages: async () => {
        throw primary;
      },
      quiesceSession: async () => {
        await Promise.resolve();
        order.push('quiesce');
        throw cleanup;
      },
      onNotice: () => undefined,
    });
    await expect(started).rejects.toMatchObject({ cause: primary, errors: [primary, cleanup] });
    expect(order).toEqual(['quiesce', 'dispose']);
  });

  it('disposes the host when the scope rejects on a failed startup, keeping the startup error first', async () => {
    const apiClose = vi.fn();
    const started = serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [{ basePath: 'own', start: () => ({ fetch: () => new Response('own'), close: apiClose }) }],
      preparePackages: async (scope) => {
        scope.own(() => {
          throw new Error('scope stuck');
        });
        throw new Error('prepare failed');
      },
      onNotice: () => undefined,
    });

    const failure = (await started.catch((error: unknown) => error)) as AggregateError;
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.message).toBe('prepare failed');
    expect((failure.errors[0] as Error).message).toBe('prepare failed');
    expect(failure.errors).toHaveLength(2);
    expect(apiClose).toHaveBeenCalledOnce();
  });

  it('disposes the host when the scope rejects on close, and shares one close result', async () => {
    const apiClose = vi.fn();
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [{ basePath: 'own', start: () => ({ fetch: () => new Response('own'), close: apiClose }) }],
      preparePackages: async (scope) => {
        scope.own(() => {
          throw new Error('scope stuck');
        });
      },
      onNotice: () => undefined,
    });

    const first = server.close();
    expect(server.close()).toBe(first);
    await expect(first).rejects.toThrow('Package APIs did not close cleanly');
    expect(apiClose).toHaveBeenCalledOnce();
  });

  it('returns a closed 404 dispatcher when a package registers nothing for this scope', async () => {
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      cwd: '/repo',
      apis: [],
      packages: [
        scopePlugin('idle', (_scope, host) => {
          return host?.scope === 'host' ? () => undefined : undefined;
        }),
      ],
      onNotice: () => undefined,
    });

    expect((await request(server, '/api/plugins/runner/x')).status).toBe(404);
    await server.close();
  });
  it('forwards optional workspaceKind into PoApiContext', async () => {
    const seen: { context?: PoApiContext } = {};
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: SESSION_ID,
      workspaceId: 'ws-session',
      workspaceKind: 'session',
      cwd: '/repo',
      apis: [echoApi('kind-probe', seen)],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    expect(seen.context?.workspaceId).toBe('ws-session');
    expect(seen.context?.workspaceKind).toBe('session');
  });
});

describe('exposeSessionService.create profile launch grants and isolation', () => {
  function fakeSessionService() {
    const calls: PoHubSessionCreateRequest[] = [];
    const service: PoHubSessionService = {
      create: vi.fn(async (req: PoHubSessionCreateRequest) => {
        calls.push(req);
        return { sessionId: `child-${calls.length}`, cwd: req.cwd };
      }),
      close: vi.fn(async () => undefined),
      isLive: vi.fn(() => true),
    };
    return { service, calls };
  }

  async function mountWithSessionService(opts: {
    sessionId?: string;
    sessionProfile?: string | null | (() => string | null | undefined);
    launchGrants?: PoProfileLaunchGrantsService;
  }) {
    const { service, calls } = fakeSessionService();
    const seen: { context?: PoApiContext } = {};
    const hostScope = await PoServerScope.open('host');
    cleanups.push(() => hostScope.dispose());
    if (opts.launchGrants !== undefined) {
      await hostScope.bind(PO_PROFILE_LAUNCH_GRANTS_CONTRACT, opts.launchGrants);
    }
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: opts.sessionId ?? 'parent-1',
      cwd: '/repo',
      parentScope: hostScope,
      sessionService: service,
      ...(opts.sessionProfile === undefined ? {} : { sessionProfile: opts.sessionProfile }),
      apis: [echoApi('probe', seen)],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    return { exposed: seen.context!.sessionService!, calls };
  }

  it('allows launching the session own profile, null profile, or default without a profileGrant', async () => {
    const { exposed, calls } = await mountWithSessionService({ sessionProfile: 'alice' });

    await exposed.create({ cwd: '/repo', name: 'own', selection: { profile: 'alice' } });
    await exposed.create({ cwd: '/repo', name: 'none', selection: { profile: null } });
    await exposed.create({ cwd: '/repo', name: 'default' });

    expect(calls.map((entry) => entry.selection?.profile)).toEqual(['alice', null, undefined]);
  });

  it('fails closed when a package caller selects a foreign profile without a valid profileGrant', async () => {
    const verify = vi.fn<PoProfileLaunchGrantsService['verify']>(() => ({ valid: false, reason: 'expired' }));
    const grants: PoProfileLaunchGrantsService = {
      issueForPackage: vi.fn(),
      issueForWorkflow: vi.fn(),
      verify,
      revoke: vi.fn(),
    };
    const { exposed, calls } = await mountWithSessionService({
      sessionProfile: 'alice',
      launchGrants: grants,
    });

    await expect(
      exposed.create({ cwd: '/repo', name: 'foreign-no-token', selection: { profile: 'bob' } }),
    ).rejects.toThrow(/requires a valid profileGrant/i);

    await expect(
      exposed.create({
        cwd: '/repo',
        name: 'foreign-expired',
        selection: { profile: 'bob' },
        profileGrant: 'plg_expired',
      }),
    ).rejects.toThrow(/refused \(expired\)/i);

    expect(calls).toHaveLength(0);
  });

  it('fails closed when PO_PROFILE_LAUNCH_GRANTS_CONTRACT is not bound', async () => {
    const { exposed, calls } = await mountWithSessionService({ sessionProfile: 'alice' });

    await expect(
      exposed.create({
        cwd: '/repo',
        name: 'foreign-unbound',
        selection: { profile: 'bob' },
        profileGrant: 'plg_some_token',
      }),
    ).rejects.toThrow(/service is unavailable/i);

    expect(calls).toHaveLength(0);
  });

  it('admits a foreign profile with a valid unexpired profileGrant, allows tools narrowing, and strips profileGrant', async () => {
    const verify = vi.fn<PoProfileLaunchGrantsService['verify']>((req) =>
      req.token === 'plg_valid' && req.profile === 'bob' && req.parentSessionId === 'parent-1'
        ? {
            valid: true,
            grant: {
              profile: 'bob',
              source: 'package-config',
              packageName: '@agimon-ai/po-agiflow',
              parentSessionId: 'parent-1',
              expiresAt: Date.now() + 60_000,
            },
          }
        : { valid: false, reason: 'unknown' },
    );
    const grants: PoProfileLaunchGrantsService = {
      issueForPackage: vi.fn(),
      issueForWorkflow: vi.fn(),
      verify,
      revoke: vi.fn(),
    };
    const { exposed, calls } = await mountWithSessionService({
      sessionId: 'parent-1',
      sessionProfile: () => 'alice',
      launchGrants: grants,
    });

    await exposed.create({
      cwd: '/repo',
      name: 'bob-child',
      selection: { profile: 'bob' },
      profileGrant: 'plg_valid',
      tools: ['read', 'grep'],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.selection).toEqual({ profile: 'bob' });
    expect(calls[0]?.tools).toEqual(['read', 'grep']);
    expect('profileGrant' in calls[0]!).toBe(false);
  });

  it('refuses package overrides of selection.preset and selection.domains', async () => {
    const { exposed, calls } = await mountWithSessionService({ sessionProfile: 'alice' });

    await expect(exposed.create({ cwd: '/repo', name: 'bad-preset', selection: { preset: 'admin' } })).rejects.toThrow(
      /selection.preset/i,
    );

    await expect(
      exposed.create({ cwd: '/repo', name: 'bad-domains', selection: { domains: ['secrets'] } }),
    ).rejects.toThrow(/selection.domains/i);

    await expect(
      exposed.create({ cwd: '/repo', name: 'bad-empty-domains', selection: { domains: [] } }),
    ).rejects.toThrow(/selection.domains/i);

    expect(calls).toHaveLength(0);
  });

  it.each([
    { title: 'a verified workflow package', name: '@agimon-ai/po-workflow', verified: true, allowed: true },
    {
      title: 'an unverified package using the workflow name',
      name: '@agimon-ai/po-workflow',
      verified: false,
      allowed: false,
    },
    {
      title: 'an undeclared package using the workflow name',
      name: '@agimon-ai/po-workflow',
      verified: false,
      declared: false,
      allowed: false,
    },
    { title: 'another verified package', name: '@agimon-ai/po-mode', verified: true, allowed: false },
  ])('limits preset and owned step selection to the verified workflow package: $title', async (example) => {
    const { name, verified, allowed, declared = true } = example;
    const { service, calls } = fakeSessionService();
    const hostScope = await PoServerScope.open('host');
    cleanups.push(() => hostScope.dispose());
    const grant = {
      profile: 'nell',
      source: 'workflow-admission' as const,
      packageName: name,
      parentSessionId: 'parent-1',
      expiresAt: Date.now() + 10000,
    };
    const issueForWorkflow = vi.fn(() => ({ ...grant, token: 'step-only' }));
    const verify = vi.fn<PoProfileLaunchGrantsService['verify']>(() => ({ valid: true, grant }));
    await hostScope.bind(PO_PROFILE_LAUNCH_GRANTS_CONTRACT, {
      issueForPackage: vi.fn(),
      issueForWorkflow,
      verify,
      revoke: vi.fn(),
    });
    let context: PoApiContext | undefined;
    const declaration = {
      packageName: name,
      entry: './src/exports/extensions/server.ts',
      module: './modules/plugin.mjs',
      scopes: ['session' as const],
      owners: [{ preset: 'coding', layer: 'tools' }],
      required: false,
    };
    const plugin = scopePlugin(name, (_scope, host) => {
      context = host.context;
    });
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: 'parent-1',
      cwd: '/repo',
      parentScope: hostScope,
      sessionService: service,
      sessionProfile: 'alice',
      apis: [],
      preparePackages: async (scope) => {
        await scope.bind(PoHeadlessHost, {
          forOwner() {
            return this;
          },
        } as never);
        if (verified) scope.admitStaticParticipant(declaration, plugin);
      },
      packages: [declared ? { declaration, plugin } : plugin],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());

    expect(context?.sessionId).toBe('parent-1');
    for (const seen of [context!, { ...context! }, Object.create(context!) as PoApiContext]) {
      const create = (selection: PoHubSessionCreateRequest['selection']) =>
        seen.sessionService!.create({ cwd: '/repo', name: 'step', selection });
      if (allowed) await create({ preset: 'copilot' });
      else await expect(create({ preset: 'copilot' })).rejects.toThrow(/selection.preset/i);
      // A package name or a preset alone never authorizes domains or a foreign profile.
      await expect(create({ domains: ['secrets'] })).rejects.toThrow(/selection.domains/i);
      await expect(create({ profile: 'bob' })).rejects.toThrow(/requires a valid profileGrant/i);
    }
    expect(calls.map((call) => call.selection)).toEqual(allowed ? Array(3).fill({ preset: 'copilot' }) : []);

    const scope = { workspaceId: 'workspace', revision: 'workspace-revision' };
    const writer = {
      profile: 'nell',
      ref: 'writer-ref',
      contentDigest: 'a'.repeat(64),
      policyDigest: 'b'.repeat(64),
      provider: { provider: 'mail', organizationId: 'org', mailboxId: 'writer', credentialRef: 'ref' },
    };
    const definition = { source: 'repo', key: 'long-blog.workflow.yml' };
    const job = 'create-article';
    const roles = ['writer'];
    const step = {
      cwd: '/repo',
      name: 'step',
      parentSessionId: 'parent-1',
      sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
      interaction: 'unattended',
      selection: { preset: 'marketing', domains: ['marketing'], profile: 'nell' },
      workflowContext: {
        run: { ownerSessionId: 'parent-1', runId: 'run', runKey: 'key', registryWorkspace: 'workspace' },
        job,
        step: 'draft',
        attempt: 1,
        config: { definition, revision: 'pinned', workflow: {} },
        jobEnvironment: {},
        stepEnvironment: {},
        state: { readConfig: vi.fn(), readState: vi.fn(), subscribe: vi.fn() },
        allocation: {
          version: 1,
          scope,
          assignments: { writer: writer.ref },
          profiles: [writer],
          requirements: { definition, revision: 'pinned', roles, groups: [{ kind: 'job', job, roles }] },
        },
        identity: { kind: 'profile', ...writer, scope, definitionRevision: 'pinned', roles },
      },
    } satisfies PoHubSessionCreateRequest;
    const create = (overrides: Partial<PoHubSessionCreateRequest>) =>
      context!.sessionService!.create({ ...step, ...overrides });
    if (!allowed) {
      await expect(create({ selection: { domains: ['marketing'] } })).rejects.toThrow(/selection.domains/);
      await expect(create({ selection: { profile: 'nell' } })).rejects.toThrow(/profileGrant/);
      expect(issueForWorkflow).not.toHaveBeenCalled();
      return;
    }
    await expect(create({ parentSessionId: 'other' })).rejects.toThrow(/selection.domains/);
    await expect(create({ sessionProvenance: 'other' })).rejects.toThrow(/selection.domains/);
    await expect(create({ workflowContext: undefined })).rejects.toThrow(/selection.domains/);
    await expect(create({ workflowContext: { ...step.workflowContext, job: 'other' } })).rejects.toThrow(
      /profileGrant/,
    );
    await expect(create({ selection: { ...step.selection, profile: 'other' } })).rejects.toThrow(/profileGrant/);
    expect(issueForWorkflow).not.toHaveBeenCalled();
    await create({});
    expect(issueForWorkflow).toHaveBeenCalledWith({ profile: 'nell', parentSessionId: 'parent-1', runId: 'run', job });
    expect(verify).toHaveBeenCalledWith({
      token: 'step-only',
      profile: 'nell',
      parentSessionId: 'parent-1',
      packageName: name,
      consume: true,
    });
    expect(calls.at(-1)).toEqual(step);
    verify.mockReturnValueOnce({ valid: false, reason: 'revoked' });
    await expect(create({})).rejects.toThrow(/revoked/);
    expect(calls).toHaveLength(4);
  });

  it('updates workflow preset permission when the same build gains or loses source verification', async () => {
    const { service, calls } = fakeSessionService();
    const name = '@agimon-ai/po-workflow';
    const declaration = {
      packageName: name,
      entry: './src/exports/extensions/server.ts',
      module: './modules/plugin.mjs',
      scopes: ['session' as const],
      owners: [{ preset: 'coding', layer: 'tools' }],
      required: false,
    };
    const verified = { ...declaration };
    let current: PoApiContext | undefined;
    const plugin = scopePlugin(name, (_scope, host) => {
      current = host.context;
    });
    const server = await serveSessionApis({
      platform: createNodePlatform(),
      ...requiredSessionCapabilities,
      sessionId: 'parent-1',
      cwd: '/repo',
      sessionService: service,
      apis: [],
      preparePackages: async (scope) => {
        await scope.bind(PoHeadlessHost, {
          forOwner() {
            return this;
          },
        } as never);
        scope.admitStaticParticipant(verified, plugin);
      },
      packages: [{ declaration, plugin }],
      onNotice: () => undefined,
    });
    cleanups.push(() => server.close());
    const create = () =>
      current!.sessionService!.create({ cwd: '/repo', name: 'step', selection: { preset: 'copilot' } });
    await expect(create()).rejects.toThrow(/selection.preset/);
    await server.reconcile!([{ declaration: verified, plugin }], [name]);
    await create();
    await server.reconcile!([{ declaration, plugin }], [name]);
    await expect(create()).rejects.toThrow(/selection.preset/);
    expect(calls).toHaveLength(1);
  });

  it('filters harness and token keys from package environment while keeping safe non-secret variables', async () => {
    const { exposed, calls } = await mountWithSessionService({ sessionProfile: 'alice' });

    await exposed.create({
      cwd: '/repo',
      name: 'env-test',
      selection: { profile: 'alice' },
      environment: {
        AGIFLOW_TASK_ID: 'task-42',
        PO_CUSTOM_LABEL: 'safe',
        PO_STATE: '/tmp/hijack.json',
        PO_ROOT: '/evil',
        PO_PRESET: 'admin',
        PO_DOMAINS: 'all',
        PO_PROFILE: 'other',
        PO_HUB_TOKEN: 'secret-hub',
        PO_INTERNAL_TOKEN: 'secret-internal',
        PO_SESSION_MEMBER: '{"subject":"forged"}',
        PI_CODING_AGENT_DIR: '/tmp/evil-agent',
        NODE_OPTIONS: '--require=/tmp/evil.js',
        HOME: '/tmp/fake-home',
        CUSTOM_API_KEY: 'sk-123',
        GITHUB_TOKEN: 'ghp-123',
        APP_SECRET: 's3cr3t',
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.environment).toEqual({
      AGIFLOW_TASK_ID: 'task-42',
      PO_CUSTOM_LABEL: 'safe',
    });
  });
});
