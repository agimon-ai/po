import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CODEMODE_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService } from '@agimon-ai/po-mode/mode';
import { Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';

const roots: string[] = [];
const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-major-headless-'));
  roots.push(root);
  const home = path.join(root, 'home');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  fs.mkdirSync(path.join(root, '.po'));
  fs.writeFileSync(
    path.join(root, '.po/presets.yaml'),
    JSON.stringify({
      preset: {
        development: { description: 'Develop', layers: [] },
        review: { description: 'Review', layers: [] },
      },
    }),
  );
  const cwd = path.join(root, 'nested');
  fs.mkdirSync(path.join(cwd, '.po'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.po/presets.yaml'), JSON.stringify({ preset: { foreign: [] } }));
  const commands: PoHeadlessCommand[] = [];
  const resources: PoHeadlessResource[] = [];
  const disposed = vi.fn();
  const changeSelection = vi.fn(async () => undefined);
  const host = {
    context: { sessionId: 'test' },
    registerResource: (resource: PoHeadlessResource) => {
      resources.push(resource);
      return { dispose: disposed };
    },
    registerCommand: (command: PoHeadlessCommand) => {
      commands.push(command);
      return { dispose: disposed };
    },
    // The preset API mounts as a session activity; it is not one of the contributions counted below.
    registerActivity: () => ({ dispose() {} }),
    changeSelection,
  } as unknown as PoHeadlessHostService;
  // A tree of one, as hub-less hosts open the session scope.
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  });
  const telemetry = {
    tracer,
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => {},
  };
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  // Serving at `root` binds po/fs to the Node platform confined there.
  const serverHost = {
    scope: 'session',
    context: { scope: 'session', cwd: root },
    registerApi: () => ({ mounted: true, dispose() {} }),
  } as unknown as PoServerHostService;
  await scope.serve({ host: serverHost, platform: { ...createNodePlatform(), telemetry } });
  await scope.bind(PoHeadlessHost, host);
  expect(await scope.install([serverPlugin])).toEqual([serverPlugin.name]);
  const dispose = async () => {
    await scope.uninstall([serverPlugin.name]);
  };
  const execution: PoHeadlessExecutionContext = {
    cwd,
    repoRoot: root,
    sessionId: 'test',
    environment: {},
    selection: { preset: 'development', activeLayers: [], domains: [], state: {} },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      entriesNewestFirst: async function* () {
        yield* [];
      },
      appendCustomEntry: vi.fn(),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    },
    shutdown: vi.fn(),
  };
  return { changeSelection, command: commands[0]!, execution, resources, dispose, disposed, scope, spans };
}

describe('headless preset command validation', () => {
  it('exposes its authoring skill and code-mode guide, and no selection blobs, then disposes every contribution', async () => {
    const { resources, execution, dispose, disposed } = await setup();
    // po/modes-config and po/model are gone. preset and activeLayers are
    // already in po/config, and the model does not need telling its own id.
    expect(resources.map((resource) => resource.name).sort()).toEqual([
      'codemode-how-to-extensions',
      'codemode-how-to-modes',
      'help-how-to-preset',
    ]);
    const authoring = resources.find((resource) => resource.name === 'help-how-to-preset')!;
    expect(await authoring.read(execution)).toContain('help-how-to-preset');
    await dispose();
    // The command, its authoring skill and the two code-mode guides.
    expect(disposed).toHaveBeenCalledTimes(4);
  });

  it('registers both namespaces as this package, because code mode hides a source that is no active package', async () => {
    const { scope } = await setup();
    const registered: string[][] = [];
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register: (source, namespace) => {
        registered.push([source, namespace.name]);
        return { dispose() {} };
      },
    } as Partial<PoCodemodeService> as PoCodemodeService);
    await scope.bind(PO_MODE_CATALOG_CONTRACT, {
      list: () => [],
      subscribe: () => () => {},
    } as Partial<ModeCatalogService> as ModeCatalogService);
    expect(registered).toEqual([
      [serverPlugin.name, 'extensions'],
      [serverPlugin.name, 'modes'],
    ]);
  });

  it('rejects unknown modes from the admitted repository before requesting a transition', async () => {
    const { changeSelection, command, execution, spans } = await setup();
    await expect(command.execute('foreign', execution)).rejects.toThrow('Unknown preset');
    expect(changeSelection).not.toHaveBeenCalled();
    expect(
      spans.filter((span) => span.name === 'po_preset.prepare_selection').map((span) => span.attributes.get('outcome')),
    ).toEqual(['failure']);
    await command.execute(' review ', execution);
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'preset', preset: 'review' });
  });

  it('opens a typed picker using the admitted repository and applies the selected value', async () => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue('review');
    await command.execute(' ', execution);
    expect(execution.client.request).toHaveBeenCalledExactlyOnceWith({
      kind: 'select',
      title: 'Preset (current: development)',
      options: [
        { label: '[x] development: core only', value: 'development' },
        { label: '[ ] review: core only', value: 'review' },
      ],
    });
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'preset', preset: 'review' });
  });

  it.each([undefined, false, '', 'development'])(
    'does not transition for cancellation or the current mode: %s',
    async (answer) => {
      const { changeSelection, command, execution } = await setup();
      vi.mocked(execution.client.request).mockResolvedValue(answer);
      await command.execute('', execution);
      expect(changeSelection).not.toHaveBeenCalled();
    },
  );

  it('does not apply a late picker result after the mounted generation retires', async () => {
    const { changeSelection, command, execution, dispose } = await setup();
    let answer!: (value: string) => void;
    const picker = new Promise<string>((resolve) => {
      answer = resolve;
    });
    vi.mocked(execution.client.request).mockReturnValue(picker);
    const result = Promise.resolve(command.execute('', execution)).then(
      () => 'completed',
      () => 'interrupted',
    );
    await vi.waitFor(() => expect(execution.client.request).toHaveBeenCalledOnce());
    // An open picker holds the generation until its 5s drain limit, then it is interrupted.
    await dispose();
    expect(await result).toBe('interrupted');
    answer('review');
    await picker;
    expect(changeSelection).not.toHaveBeenCalled();
  }, 20_000);

  it('validates picker responses and propagates transition failures', async () => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue('foreign');
    await expect(command.execute('', execution)).rejects.toThrow('Unknown preset');
    expect(changeSelection).not.toHaveBeenCalled();
    vi.mocked(execution.client.request).mockResolvedValue('review');
    changeSelection.mockRejectedValueOnce(new Error('Selection was not applied'));
    await expect(command.execute('', execution)).rejects.toThrow('Selection was not applied');
  });
});
