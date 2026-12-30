import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { gateApproval, type PoApprovalService } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { translateMessage } from '@agimon-ai/po-core/locale';
import {
  PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
  PO_SPACE_CONTRACT,
  type PoSpaceService,
} from '@agimon-ai/po-core/platform';
import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PoServerScope,
  type PoPluginToolExecution,
} from '@agimon-ai/po-core/serverPlugin';
import { nodeArtifactFiles } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

import resourceFile from '../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-artifacts.server';
import { moveArtifact } from '../src/services/artifactFiles';
import { createArtifactActions, createArtifactNamespace } from '../src/services/artifactNamespace';
import { createArtifactStorage } from '../src/services/artifacts';
import { testPath } from './testPath';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ann = { principal: { issuer: 'https://id', subject: 'ann' }, org: 'org' };
const movers: unknown[] = [];

/** po-space's move, without depending on the default package. */
function fakeSpace(shelf: string): PoSpaceService {
  return {
    spaces: async () => [{ id: 'personal', label: 'Personal' }],
    resolve: async () => ({ root: shelf }),
    moveIn: async (caller: unknown, id: string, source: { root: string; path: string }, signal: AbortSignal) => {
      signal.throwIfAborted();
      movers.push(caller);
      const moved = await moveArtifact(testPath, source.root, shelf, source.path, undefined, nodeArtifactFiles);
      return { path: source.path, reference: `@space:${id}/${source.path}`, ...moved };
    },
    registerProvider: () => () => undefined,
  } as unknown as PoSpaceService;
}

async function fixture(codeMode = false, space = true) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-actions-'));
  cleanup.push(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'session');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'report.md'), 'original');
  const storage = createArtifactStorage(testPath, { HOME: home }, nodeArtifactFiles);
  const shelf = path.join(home, 'shelf');
  const options = { sessionId: 'session', root, storage, caller: ann, assertAvailable: vi.fn() };
  const restriction = { dispose: vi.fn() };
  const registerToolRestriction = vi.fn(() => restriction);
  const agent = { registerToolRestriction } as unknown as PoHeadlessHostService;
  const actions = createArtifactActions(agent, options);
  const host = await PoServerScope.open('host');
  cleanup.push(() => host.dispose());
  const scope = await PoServerScope.open('session', host);
  cleanup.push(() => scope.dispose());
  const registration = { dispose: vi.fn() };
  const register = vi.fn((_source: string, _namespace: PoCodemodeNamespace) => registration);
  if (codeMode) await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);
  if (space) await host.bind(PO_SPACE_CONTRACT, fakeSpace(shelf));
  scope.own(actions.bind(scope));
  const abort = new AbortController();
  const disposers: (() => void | Promise<void>)[] = [];
  const namespace = createArtifactNamespace(options, actions.space);
  const run = {
    sessionId: 'session',
    signal: abort.signal,
    onDispose: (close: () => void | Promise<void>) => disposers.push(close),
    record: vi.fn(),
  };
  const api = namespace.bind(run) as {
    moveToSpace(input: unknown): Promise<{ path: string; reference: string; partial?: string }>;
    moveToHost(input: unknown): Promise<{ path: string; reference: string; partial?: string }>;
  };
  const execution: PoPluginToolExecution = { cwd: home, toolCallId: 'test', notify: vi.fn(), update: vi.fn() };
  return {
    root,
    shelf,
    storage,
    options,
    actions,
    host,
    scope,
    register,
    registration,
    registerToolRestriction,
    restriction,
    abort,
    disposers,
    namespace,
    run,
    api,
    execution,
  };
}

it('keeps a working direct tool without code mode and moves only the current session file', async () => {
  const f = await fixture();
  expect(f.register).not.toHaveBeenCalled();
  expect(f.registerToolRestriction).not.toHaveBeenCalled();
  expect(f.actions.restriction.restrict()).toEqual({});
  expect(f.actions.tool.when).toBeUndefined();
  expect(f.actions.tool.name).toBe('artifacts_move_to_space');
  const value = await f.actions.tool.execute({ path: 'report.md' }, f.execution);
  expect(value.details).toEqual({ path: 'report.md', reference: '@space:personal/report.md' });
  // The session's own person moves the file; nothing in the input can name another.
  expect(movers.at(-1)).toBe(ann);
  expect(await fs.readFile(path.join(f.shelf, 'report.md'), 'utf8')).toBe('original');
  await expect(fs.stat(path.join(f.root, 'report.md'))).rejects.toThrow();
});

it('offers no move without po-space, and withdraws it again when po-space goes away', async () => {
  const f = await fixture(true, false);
  expect(f.register).not.toHaveBeenCalled();
  expect(f.actions.restriction.restrict()).toEqual({ excludedTools: ['artifacts_move_to_space'] });
  await expect(f.actions.tool.execute({ path: 'report.md' }, f.execution)).rejects.toMatchObject({ status: 503 });
  expect(await fs.readFile(path.join(f.root, 'report.md'), 'utf8')).toBe('original');
  const changed = vi.fn();
  f.actions.restriction.subscribe(changed);
  const withdraw = await f.host.bind(PO_SPACE_CONTRACT, fakeSpace(f.shelf));
  await vi.waitFor(() => expect(f.actions.restriction.restrict()).toEqual({}));
  expect(f.register).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalled();
  await withdraw();
  await vi.waitFor(() =>
    expect(f.actions.restriction.restrict()).toEqual({ excludedTools: ['artifacts_move_to_space'] }),
  );
  expect(f.registration.dispose).toHaveBeenCalledOnce();
});

it('registers the namespace and restriction together and disposes both on dependency withdrawal', async () => {
  const f = await fixture(true);
  expect(f.register).toHaveBeenCalledExactlyOnceWith(
    '@agimon-ai/po-artifact',
    expect.objectContaining({ name: 'artifacts' }),
  );
  expect(f.registerToolRestriction).toHaveBeenCalledExactlyOnceWith({ excludedTools: ['artifacts_move_to_space'] });
  await f.scope.dispose();
  expect(f.registration.dispose).toHaveBeenCalledOnce();
  expect(f.restriction.dispose).toHaveBeenCalledOnce();
});

it('refuses another session, cancelled runs, disposed runs and invalid boundary input without moving', async () => {
  const f = await fixture();
  expect(() => f.namespace.bind({ ...f.run, sessionId: 'other' })).toThrow('another session');
  for (const input of [null, {}, { path: 1 }, { path: 'report.md', sessionId: 'other' }, { path: '../report.md' }])
    await expect(f.api.moveToSpace(input)).rejects.toThrow();
  f.abort.abort(new Error('Stopped'));
  await expect(f.api.moveToSpace({ path: 'report.md' })).rejects.toThrow('Stopped');
  await expect(
    f.actions.tool.execute({ path: 'report.md' }, { ...f.execution, signal: f.abort.signal }),
  ).rejects.toThrow('Stopped');
  const g = await fixture();
  for (const close of g.disposers) await close();
  await expect(g.api.moveToSpace({ path: 'report.md' })).rejects.toThrow('disposed');
  expect(await fs.readFile(path.join(f.root, 'report.md'), 'utf8')).toBe('original');
  await expect(fs.stat(f.shelf)).rejects.toThrow();
});

it('returns JSON and records namespace moves, never overwriting a clash', async () => {
  const f = await fixture();
  await fs.mkdir(f.shelf, { recursive: true });
  await fs.writeFile(path.join(f.shelf, 'report.md'), 'shelf');
  await expect(f.api.moveToSpace({ path: 'report.md' })).rejects.toThrow();
  expect(await fs.readFile(path.join(f.root, 'report.md'), 'utf8')).toBe('original');
  expect(await fs.readFile(path.join(f.shelf, 'report.md'), 'utf8')).toBe('shelf');
  await fs.rm(path.join(f.shelf, 'report.md'));
  const value = await f.api.moveToSpace({ path: 'report.md' });
  expect(JSON.parse(JSON.stringify(value))).toEqual({ path: 'report.md', reference: '@space:personal/report.md' });
  expect(movers.at(-1)).toBe(ann);
  expect(f.run.record).toHaveBeenLastCalledWith(
    expect.objectContaining({ tool: 'artifacts_move_to_space', ok: true, args: { path: 'report.md' } }),
  );
  value.path = 'changed';
  expect(f.run.record.mock.calls.at(-1)![0].result.details.path).toBe('report.md');
});

it('keeps moveToHost as the older name for a Personal move', async () => {
  const f = await fixture();
  expect(await f.api.moveToHost({ path: 'report.md' })).toEqual({
    path: 'report.md',
    reference: '@space:personal/report.md',
  });
  expect(await fs.readFile(path.join(f.shelf, 'report.md'), 'utf8')).toBe('original');
});

it('returns the receipt when the run is cancelled while the move runs', async () => {
  const f = await fixture(false, false);
  const space = fakeSpace(f.shelf);
  const moveIn = space.moveIn.bind(space);
  await f.host.bind(PO_SPACE_CONTRACT, {
    ...space,
    moveIn: async (...args: Parameters<PoSpaceService['moveIn']>) => {
      const moved = await moveIn(...args);
      f.abort.abort(new Error('Stopped'));
      return moved;
    },
  });
  await vi.waitFor(() => expect(f.actions.restriction.restrict()).toEqual({}));
  const value = await f.actions.tool.execute({ path: 'report.md' }, { ...f.execution, signal: f.abort.signal });
  expect(f.abort.signal.aborted).toBe(true);
  expect(value.details).toEqual({ path: 'report.md', reference: '@space:personal/report.md' });
});

it('requires human approval on both surfaces and a refusal leaves files untouched', async () => {
  const f = await fixture();
  const policies = [f.actions.tool.approval!, f.namespace.approval!.moveToSpace!, f.namespace.approval!.moveToHost!];
  for (const policy of policies) {
    expect(policy.requirement).toBe('human');
    const admission = await gateApproval({
      policy,
      input: { path: 'report.md' },
      arguments: { path: 'report.md' },
      sessionId: 'session',
      toolCallId: 'test',
      operation: { kind: 'tool', name: f.actions.tool.name },
      service: {
        submit: vi.fn(async () => {
          throw new Error('Denied by the person');
        }),
      } as unknown as PoApprovalService,
    });
    if (admission.ok) await f.actions.tool.execute({ path: 'report.md' }, f.execution);
    expect(admission).toMatchObject({ ok: false, reason: expect.stringContaining('Denied by the person') });
  }
  expect(await fs.readFile(path.join(f.root, 'report.md'), 'utf8')).toBe('original');
  await expect(fs.stat(f.shelf)).rejects.toThrow();
});

it('describes the file, default destination and audience on both approval surfaces', async () => {
  const f = await fixture();
  for (const policy of [
    f.actions.tool.approval!,
    f.namespace.approval!.moveToSpace!,
    f.namespace.approval!.moveToHost!,
  ]) {
    const args = await policy.resolve!([{ path: 'report.md' }]);
    expect(args).toEqual([{ path: 'report.md', space: 'personal' }]);
    expect(await policy.describe(args[0])).toEqual({
      source: 'Files',
      title: 'Move a file to a space',
      summary: expect.stringContaining('without overwriting'),
      details: [
        { label: 'File', value: 'report.md' },
        { label: 'Destination', value: 'Personal' },
        { label: 'Who can use it', value: expect.stringContaining('same person') },
      ],
      artifacts: [{ path: 'report.md', label: 'File to move' }],
    });
    for (const input of [
      null,
      {},
      { path: '../secret' },
      { path: '/secret' },
      { path: 'a\\b' },
      { path: 'a', extra: true },
    ])
      expect(() => policy.resolve!([input])).toThrow();
  }
});

it('uses the provider space name and does not claim it is available to everyone', async () => {
  const f = await fixture();
  const namespace = createArtifactNamespace(f.options, () => ({
    ...fakeSpace(f.shelf),
    spaces: async () => [
      { id: 'team', label: 'Design team', kind: 'provider', capabilities: PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES },
    ],
  }));
  const policy = namespace.approval!.moveToSpace!;
  const args = await policy.resolve!([{ path: 'report.md', space: 'team' }]);
  expect(args).toEqual([{ path: 'report.md', space: 'team' }]);
  expect((await policy.describe(args[0])).details).toContainEqual({ label: 'Destination', value: 'Design team' });
  expect((await policy.describe(args[0])).details).toContainEqual({
    label: 'Who can use it',
    value: "People and sessions allowed by this space's provider, which checks access on every call.",
  });
  await expect(policy.describe({ path: 'report.md', space: 'unknown' })).rejects.toThrow('unavailable');
});

it('keeps long paths verbatim and refuses content beyond the approval limit', async () => {
  const f = await fixture();
  const policy = f.actions.tool.approval!;
  const longPath = 'a'.repeat(301);
  expect(await policy.describe({ path: longPath })).toMatchObject({
    content: longPath,
    details: expect.arrayContaining([{ label: 'File', value: 'Full path below' }]),
    artifacts: [{ path: longPath, label: 'File to move' }],
  });
  expect((await policy.describe({ path: 'a'.repeat(65_536) })).content).toHaveLength(65_536);
  await expect(policy.describe({ path: 'a'.repeat(65_537) })).rejects.toThrow('too long');
});

it('ships the pinned ungated skill in the package allowlist and index', async () => {
  const manifest = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
    files: string[];
  };
  expect(manifest.files).toContain('src/prompts');
  expect(manifest.files).toContain('llms.txt');
  const resource = Effect.runSync(
    Effect.provideService(resourceFile.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
  );
  expect(resource).toMatchObject({ kind: 'skill', pinned: true });
  expect(resource).not.toHaveProperty('when');
  const text = await fs.readFile(new URL('../src/prompts/codemode-how-to-artifacts/SKILL.md', import.meta.url), 'utf8');
  expect(text).toContain('@space:<id>/<path>');
  expect(text).toContain('@artifact:host/<path>');
  expect(text).not.toContain('\u2014');
  expect(await fs.readFile(new URL('../llms.txt', import.meta.url), 'utf8')).toContain(
    './src/prompts/codemode-how-to-artifacts/SKILL.md',
  );
});

it('translates move approval chrome but preserves the destination and path', async () => {
  const f = await fixture();
  for (const locale of [undefined, 'zh-CN', 'en']) {
    const namespace = createArtifactNamespace(
      {
        ...f.options,
        translate: (key, fallback, vars) =>
          translateMessage(
            {
              'zh-CN': {
                'artifact.approval.source': '文件',
                'artifact.approval.moveTitle': '将文件移至空间',
                'artifact.approval.file': '文件',
                'artifact.approval.destination': '目标位置',
              },
            },
            locale,
            key,
            fallback,
            vars,
          ),
      },
      f.actions.space,
    );
    const card = await namespace.approval!.moveToSpace!.describe({ path: 'report.md' });
    expect(card.source).toBe(locale === 'zh-CN' ? '文件' : 'Files');
    expect(card.title).toBe(locale === 'zh-CN' ? '将文件移至空间' : 'Move a file to a space');
    expect(card.details?.slice(0, 2)).toEqual([
      { label: locale === 'zh-CN' ? '文件' : 'File', value: 'report.md' },
      { label: locale === 'zh-CN' ? '目标位置' : 'Destination', value: 'Personal' },
    ]);
    expect(card.artifacts?.[0]?.path).toBe('report.md');
  }
});
