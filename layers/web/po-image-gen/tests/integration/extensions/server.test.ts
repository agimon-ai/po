import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { createProviderCapabilities } from '@agimon-ai/po-core/modelGateway';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { type PoServerHostService, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import {
  CODEX_PROVIDER_ID,
  PO_CODEX_CONNECTOR_SCOPES,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
  PO_CODEX_BACKEND_CONTRACT,
} from '@agimon-ai/po-core/sharedModels';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Logger, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { IMAGE_ARTIFACTS_CONTRACT } from '../../../src/schemas/contracts';

/** Serves a session scope with a recording mount table; session APIs mount through agent activities. */
async function servedScope(
  host: Partial<PoServerHostService>,
  homeDirectory: string,
  parent?: PoServerScope,
  telemetry?: Parameters<PoServerScope['serve']>[0]['platform']['telemetry'],
) {
  const scope = await PoServerScope.open('session', parent);
  await scope.serve({
    host: {
      scope: 'session',
      registerApi: () => ({ mounted: true, dispose() {} }),
      registerChannel: () => ({ dispose() {} }),
      registerMethod: () => ({ dispose() {} }),
      mounted: () => [],
      mountedChannels: () => [],
      ...host,
    } as PoServerHostService,
    platform: { ...createNodePlatform({ homeDirectory }), telemetry },
  });
  return scope;
}

it('saves and reads routed tool output using the admitted session temp directory', async () => {
  const homeDirectory = await realpath(await mkdtemp(join(tmpdir(), 'po-imagegen-plugin-')));
  const temporaryDirectory = join(homeDirectory, 'session-temp');
  const otherDirectory = join(homeDirectory, 'other-temp');
  await mkdir(temporaryDirectory, { mode: 0o700 });
  await mkdir(otherDirectory, { mode: 0o700 });
  const environment = {
    PO_HOME: join(homeDirectory, 'po-home'),
    PO_SESSION_TEMP_DIR: temporaryDirectory,
  };
  const span = vi.fn(Tracer.nativeTracer.span);
  const telemetry = {
    tracer: Tracer.make({ span }),
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => undefined,
  };
  const dispose = vi.fn();
  let tool: PoHeadlessTool | undefined;
  // A tree of one, as hub-less hosts open the session scope.
  let api: PoApi | undefined;
  const activities: PoHeadlessActivity[] = [];
  const scope = await servedScope(
    {
      context: { scope: 'session', cwd: homeDirectory, homeDirectory, environment, onNotice() {} },
      registerApi(value: PoApi) {
        api = value;
        return { mounted: true, dispose };
      },
    },
    homeDirectory,
    undefined,
    telemetry,
  );
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment },
    registerActivity: (activity: PoHeadlessActivity) => (activities.push(activity), { dispose }),
    registerTool: (value: PoHeadlessTool) => {
      tool = value;
      return { dispose };
    },
    registerResource: () => ({ dispose }),
  } as unknown as PoHeadlessHostService);
  try {
    await scope.install([serverPlugin]);
    const stopApi = await activities
      .find((activity) => activity.name === 'api:images')!
      .start({} as PoHeadlessHostService['context']);
    expect(tool?.name).toBe('imagegen');
    if (!tool) throw new Error('Imagegen tool was not registered');
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=';
    await scope.bind(PO_CODEX_BACKEND_CONTRACT, {
      available: Effect.succeed(true),
      request: () => Effect.succeed({ status: 200, ok: true, headers: {}, json: { data: [{ b64_json: data }] } }),
    });
    const execution = {
      sessionId: 'session',
    } as unknown as PoHeadlessExecutionContext;
    const result = await tool.execute('call', { prompt: 'A quiet landscape' }, undefined, undefined, execution);
    expect(
      span.mock.results
        .filter((result) => result.type === 'return' && result.value.name === 'po_image_gen.provider')
        .map((result) => [...result.value.attributes]),
    ).toEqual(Array.from({ length: 2 }, () => []));
    expect(result.content[0]).toEqual({ type: 'image', data, mimeType: 'image/png' });
    const originalPath = join(temporaryDirectory, 'images', 'call.png');
    expect(await readFile(originalPath)).toEqual(Buffer.from(data, 'base64'));
    expect(result.details).toMatchObject({ savedPath: originalPath });
    expect(api?.basePath).toBe('images');
    if (!api) throw new Error('Images API was not registered');
    const handler = api.start({ scope: 'session', sessionId: 'session', environment, onNotice() {} });
    const response = await handler.fetch(new Request('http://test/artifacts'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sessionId: 'session', items: [{ id: 'call' }] });
    const original = await handler.fetch(new Request('http://test/artifact?id=call'));
    expect(original.status).toBe(200);
    expect(await original.json()).toMatchObject({ sessionId: 'session', originalPath, data });
    const other = api.start({
      scope: 'session',
      sessionId: 'other',
      environment: { ...environment, PO_SESSION_TEMP_DIR: otherDirectory },
      onNotice() {},
    });
    const missing = await other.fetch(new Request('http://test/artifact?id=call'));
    expect(missing.status).toBe(404);
    // An unread body keeps its request open, and disposal waits for open requests.
    await missing.text();
    const otherList = await other.fetch(new Request('http://test/artifacts'));
    expect(otherList.status).toBe(200);
    expect(await otherList.json()).toMatchObject({ sessionId: 'other', items: [] });
    handler.close();
    other.close();
    await stopApi?.();
    await scope.uninstall([serverPlugin.name]);
    expect(dispose).toHaveBeenCalled();
  } finally {
    await scope.dispose();
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

it('copies each generated image into the session artifacts as it is made', async () => {
  const homeDirectory = await realpath(await mkdtemp(join(tmpdir(), 'po-imagegen-artifacts-')));
  const temporaryDirectory = join(homeDirectory, 'session-temp');
  const artifactRoot = join(homeDirectory, 'artifacts');
  await mkdir(temporaryDirectory, { mode: 0o700 });
  await mkdir(artifactRoot, { mode: 0o700 });
  const environment = { PO_HOME: join(homeDirectory, 'po-home'), PO_SESSION_TEMP_DIR: temporaryDirectory };
  let tool: PoHeadlessTool | undefined;
  // The fs is the one the served platform published; the artifact storage is po-artifact's host binding.
  const hostScope = await PoServerScope.open('host');
  const caps = createProviderCapabilities();
  await hostScope.bind(PO_PROVIDER_CAPABILITIES_CONTRACT, caps);
  await hostScope.bind(IMAGE_ARTIFACTS_CONTRACT, { rootForSession: async () => artifactRoot });
  const scope = await servedScope(
    {
      context: {
        scope: 'session',
        cwd: homeDirectory,
        homeDirectory,
        environment,
        sessionId: 'session',
        onNotice() {},
      },
    },
    homeDirectory,
    hostScope,
  );
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment },
    registerActivity: () => ({ dispose() {} }),
    registerToolRestriction: () => ({ dispose() {} }),
    registerTool: (value: PoHeadlessTool) => {
      tool = value;
      return { dispose() {} };
    },
    registerResource: () => ({ dispose() {} }),
  } as unknown as PoHeadlessHostService);
  try {
    await scope.install([serverPlugin]);
    expect(caps.requestsFor(CODEX_PROVIDER_ID)).toEqual([
      {
        providerId: CODEX_PROVIDER_ID,
        pluginId: '@agimon-ai/po-image-gen',
        capability: 'connectors',
        scopes: [...PO_CODEX_CONNECTOR_SCOPES].sort(),
      },
    ]);
    if (!tool) throw new Error('Imagegen tool was not registered');
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=';
    await scope.bind(PO_CODEX_BACKEND_CONTRACT, {
      available: Effect.succeed(true),
      request: () => Effect.succeed({ status: 200, ok: true, headers: {}, json: { data: [{ b64_json: data }] } }),
    });
    const execution = {
      sessionId: 'session',
    } as unknown as PoHeadlessExecutionContext;
    await tool.execute('call', { prompt: 'A quiet landscape' }, undefined, undefined, execution);
    const copies = await readdir(join(artifactRoot, 'generated-images'));
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^a-quiet-landscape-[0-9a-f]{12}\.png$/u);
    expect(await readFile(join(artifactRoot, 'generated-images', copies[0]!))).toEqual(Buffer.from(data, 'base64'));
    await scope.uninstall([serverPlugin.name]);
    expect(caps.requestsFor(CODEX_PROVIDER_ID)).toEqual([]);
  } finally {
    await scope.dispose();
    await hostScope.dispose();
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

it('rolls back codemode registration if registerToolRestriction throws and stops following on unmount', async () => {
  const homeDirectory = await realpath(await mkdtemp(join(tmpdir(), 'po-imagegen-rollback-')));
  const temporaryDirectory = join(homeDirectory, 'tmp');
  await mkdir(temporaryDirectory, { recursive: true });
  const environment = { PO_HOME: join(homeDirectory, 'po-home'), PO_SESSION_TEMP_DIR: temporaryDirectory };
  const hostScope = await PoServerScope.open('host');
  const scope = await servedScope(
    {
      context: {
        scope: 'session',
        cwd: homeDirectory,
        homeDirectory,
        environment,
        sessionId: 'session',
        onNotice() {},
      },
    },
    homeDirectory,
    hostScope,
  );
  const disposeRegistration = vi.fn();
  const register = vi.fn(() => ({ dispose: disposeRegistration }));
  let throwRestriction = true;
  const disposeRestriction = vi.fn();
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment },
    registerActivity: () => ({ dispose() {} }),
    registerToolRestriction: () => {
      if (throwRestriction) throw new Error('restriction rejected');
      return { dispose: disposeRestriction };
    },
    registerTool: () => ({ dispose() {} }),
    registerResource: () => ({ dispose() {} }),
  } as unknown as PoHeadlessHostService);
  try {
    await scope.install([serverPlugin]);
    // Binding codemode when registerToolRestriction throws must roll back the registration.
    const releaseBroken = await scope.bind(PO_CODEMODE_CONTRACT, { register } as never);
    expect(register).toHaveBeenCalledTimes(1);
    expect(disposeRegistration).toHaveBeenCalledTimes(1);
    await releaseBroken();
    // After recovery, binding codemode attaches and uninstall tears down both restriction and registration.
    throwRestriction = false;
    await scope.bind(PO_CODEMODE_CONTRACT, { register } as never);
    expect(register).toHaveBeenCalledTimes(2);
    expect(disposeRestriction).not.toHaveBeenCalled();
    await scope.uninstall([serverPlugin.name]);
    expect(disposeRestriction).toHaveBeenCalledTimes(1);
    expect(disposeRegistration).toHaveBeenCalledTimes(2);
  } finally {
    await scope.dispose();
    await hostScope.dispose();
    await rm(homeDirectory, { recursive: true, force: true });
  }
});
