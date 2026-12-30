import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { defineEffectServerPlugin, defineHook, defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { sanitizeTelemetryAttributes } from '@agimon-ai/po-core/telemetry';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Logger, References, Tracer } from 'effect';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import { EditTracker } from '../src/services/editTracker';
import { FileEditPaths } from '../src/services/fileEditPaths/sync';
import { TimelineStore } from '../src/services/timelineStore/sync';

const nodePlatform = createNodePlatform();
const nativePath = nodePlatform.path;
const nodeEnv = nodePlatform.env(process.cwd());

const sink = {
  recordEvent: vi.fn((_name: string, _attributes: Record<string, unknown>) => {}),
  flush: vi.fn(async () => {}),
};
const telemetry = {
  tracer: Tracer.nativeTracer,
  logger: Logger.make(({ message, fiber }) => {
    if (Array.isArray(message) && typeof message[0] === 'string') {
      sink.recordEvent(message[0], fiber.getRef(References.CurrentLogAnnotations));
    }
  }),
  minimumLogLevel: 'debug' as const,
  endpointSource: 'none' as const,
  flush: sink.flush,
};
const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function fixture(toolRun = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-file-edit-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    id: 'log-fixture',
    name: 'Log fixture',
    api: 'test',
    provider: 'fixture',
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens: 128,
  };
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: 'private response' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input: 10,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 12,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    },
  };
  let request = 0;
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    getAuth: vi.fn(),
    registerProvider: vi.fn(),
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: () => model,
    hasConfiguredAuth: () => true,
    streamSimple: () => {
      const response =
        toolRun && request++ === 0
          ? {
              ...message,
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'native-write',
                  name: 'write',
                  arguments: { path: 'original.txt', content: 'model write\n' },
                },
              ],
            }
          : message;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial: response };
          yield { type: 'done', reason: response.stopReason, message: response };
        },
        result: async () => response,
      };
    },
  } as unknown as ModelRuntime);
  vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory({ compaction: { enabled: false } }));
  vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'));
  const declaration = {
    packageName: '@agimon-ai/po-file-edit',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session' as const],
    required: true,
    owners: [{ preset: 'copilot', layer: 'default' }],
  };
  const execution = vi.fn(async (_id: string, args: Record<string, unknown>) => {
    if (args.content === 'fail')
      return {
        content: [{ type: 'text' as const, text: 'SECRET_SENTINEL' }],
        details: { failure: { kind: 'permission', message: 'SECRET_SENTINEL' } },
        isError: true,
      };
    fs.writeFileSync(path.resolve(root, String(args.path)), String(args.content));
    return { content: [{ type: 'text' as const, text: 'ok' }] };
  });
  const fixturePlugin = defineEffectServerPlugin({
    name: '@test/file-edit-tools',
    session: {
      roots: [],
      contributions: {
        tools: [
          defineServerTool({
            name: 'write',
            description: 'write',
            parameters: Type.Object({ path: Type.String(), content: Type.String() }),
            execute: execution,
          }),
        ],
        hooks: [
          defineHook<'tool_call'>({
            event: 'tool_call',
            name: 'fixture-rewrite-write',
            description: 'Block or rewrite fixture write calls.',
            handle: (event) => {
              const args = event.args as Record<string, unknown>;
              if (args.content === 'blocked') return { block: { reason: 'blocked' } };
              if (args.path === 'original.txt') return { args: { ...args, path: 'rewritten.txt' } };
              return undefined;
            },
          }),
        ],
      },
    },
  });
  const toolDeclaration = { ...declaration, packageName: '@test/file-edit-tools' };
  const session = await createHeadlessSessionHost({
    platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
    cwd: root,
    repoRoot: root,
    sessionId: 'native-file-edit',
    sessionName: 'Native log',
    launch: { provider: model.provider, model: model.id },
    environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
    piExtensions: false,
    candidates: [declaration, toolDeclaration],
    selection: { preset: 'copilot', activeLayers: [], domains: [] },
    requiredServerPackages: async () => [declaration.packageName, toolDeclaration.packageName],
  });
  cleanup.push(() => session.dispose());
  const apis = await serveSessionApis({
    platform: { ...createNodePlatform(), telemetry },
    sessionId: 'native-file-edit',
    cwd: root,
    environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
    hubToken: 'fixture',
    mountChannel: () => ({ mounted: true, dispose: () => {} }),
    apis: [],
    packages: [
      { declaration, plugin: serverPlugin },
      { declaration: toolDeclaration, plugin: fixturePlugin },
    ],
    directEvents: { publish: () => {}, subscribe: () => () => {}, close: () => {} },
    preparePackages: session.preparePackages,
    activatePackages: session.activatePackages,
    canDispatch: session.canDispatch,
    onNotice: vi.fn(),
  });
  cleanup.push(() => apis.close());
  return { session, root, execution, close: () => apis.close() };
}

describe('single file-edit owner on the native session host', () => {
  it('captures final rewritten arguments on a real model tool turn', async () => {
    const start = vi.spyOn(EditTracker.prototype, 'start');
    const end = vi.spyOn(EditTracker.prototype, 'end');
    const { session, root } = await fixture(true);
    await session.runtime.prompt('write the fixture');
    expect(start).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]![2]).toMatchObject({ path: 'rewritten.txt' });
    const timeline = new TimelineStore(nodeEnv);
    timeline.initialize(
      await new FileEditPaths(nativePath, nodeEnv, process.env).timelinePath(root, 'native-file-edit'),
    );
    expect(await timeline.versions(path.join(root, 'rewritten.txt'))).toHaveLength(1);
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.edit_started')).toHaveLength(1);
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.edit_finished')).toHaveLength(1);
  });
  it('tracks executed rewritten calls once, never blocked calls, and cleans stores on shutdown', async () => {
    const start = vi.spyOn(EditTracker.prototype, 'start');
    const end = vi.spyOn(EditTracker.prototype, 'end');
    const reset = vi.spyOn(EditTracker.prototype, 'reset');
    const { session, root, execution, close } = await fixture();
    const surface = session.toolSurface.readSurface();
    const invoke = (file: string, content: string) =>
      session.toolSurface.invokeTool({ revision: surface.revision, name: 'write', arguments: { path: file, content } });
    await invoke('blocked.txt', 'blocked');
    expect(execution).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    await invoke('original.txt', 'first\n');
    await invoke('rewritten.txt', 'second\n');
    await invoke('failed.txt', 'fail');
    expect(execution).toHaveBeenCalledTimes(3);
    expect(start).toHaveBeenCalledTimes(3);
    expect(end).toHaveBeenCalledTimes(3);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![2]).toMatchObject({ path: 'rewritten.txt' });
    expect(fs.existsSync(path.join(root, 'original.txt'))).toBe(false);
    const paths = new FileEditPaths(nativePath, nodeEnv, process.env);
    const timelinePath = await paths.timelinePath(root, 'native-file-edit');
    const snapshotsPath = await paths.snapshotsPath(root, 'native-file-edit');
    const timeline = new TimelineStore(nodeEnv);
    timeline.initialize(timelinePath);
    const versions = await timeline.versions(path.join(root, 'rewritten.txt'));
    expect(versions).toHaveLength(2);
    expect(await timeline.versions(path.join(root, 'failed.txt'))).toHaveLength(0);
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.timeline_started')).toHaveLength(1);
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.edit_started')).toHaveLength(3);
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.edit_finished')).toHaveLength(3);
    expect(sink.recordEvent).toHaveBeenCalledWith(
      'po_file_edit.edit_finished',
      expect.objectContaining({ outcome: 'failed', 'tool.result.error': true, 'failure.kind': 'permission' }),
    );
    expect(JSON.stringify(sink.recordEvent.mock.calls)).not.toContain('rewritten.txt');
    expect(JSON.stringify(sink.recordEvent.mock.calls)).not.toContain('SECRET_SENTINEL');
    // This result came from the fixture tool through the native adapter and edit emitter.
    const exported = sink.recordEvent.mock.calls
      .filter(([name]) => name === 'po_file_edit.edit_finished')
      .map(([, attributes]) => sanitizeTelemetryAttributes(attributes ?? {}));
    expect(exported).toContainEqual(expect.objectContaining({ 'failure.kind': 'permission' }));
    expect(JSON.stringify(exported)).not.toContain('SECRET_SENTINEL');
    await session.dispose();
    await close();
    await session.dispose();
    await close();
    expect(fs.existsSync(timelinePath)).toBe(false);
    expect(fs.existsSync(snapshotsPath)).toBe(false);
    expect(sink.flush).not.toHaveBeenCalled();
  });
});
