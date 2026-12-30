import nodePath from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { FileSystem, PoPlatform } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { DESIGN_CAPABILITIES_CONTRACT, serverPlugin } from '../../../src/exports/portable';
import { portableDesignNamespace } from '../../../src/services/designNamespace/portable';
import { createDesignOperations } from '../../../src/services/designOperations/index.edge';
import { projectPath } from '../../../src/services/stylePath';

const path = projectPath(nodePath.posix);
vi.mock('@agimon-ai/po-style-system-tooling', () => {
  throw new Error('Node tooling imported');
});
const signal = new AbortController().signal;
function fixture() {
  const target = {
    version: 1,
    appPath: '.',
    storyPath: 'Button.stories.tsx',
    storyExport: 'Primary',
    managedTokens: ['--po-bg'],
    mockup: true,
  };
  const data = new Map([
    ['/repo/target.json', JSON.stringify(target)],
    ['/repo/Button.stories.tsx', "throw Error('not executed'); export const Primary = { name: 'Play' };"],
    ['/repo/vite.config.ts', "throw Error('not executed')"],
  ]);
  const ok = <T>(value: T) => ({ ok: true, value });
  const fs = {
    canonicalPath: async (name: string) => ok(name),
    fileInfo: async (name: string) =>
      ok({ kind: data.has(name) ? 'file' : 'directory', size: data.get(name)?.length ?? 0 }),
    openBinaryReader: vi.fn(async (name: string) => {
      const source = data.get(name);
      if (!source) throw new Error(name);
      const bytes = new TextEncoder().encode(source);
      return ok({
        info: async () => ok({ size: bytes.length }),
        read: async () => ok(bytes),
        close: async () => ok(undefined),
      });
    }),
  };
  return {
    data,
    fs,
    ops: createDesignOperations({ workspaceRoot: '/repo', cwd: '/repo', fs: fs as unknown as FileSystem, path }),
  };
}
it('uses only the six worker path operations and static manifests', async () => {
  expect(Object.keys(path).sort()).toEqual(['dirname', 'isAbsolute', 'join', 'relative', 'resolve', 'sep']);
  const { ops, fs } = fixture();
  expect(await ops.discover({ targetPath: 'target.json' }, signal)).toEqual({
    component: {
      appPath: '.',
      storyPath: 'Button.stories.tsx',
      projectResolution: 'explicit',
      exports: [{ exportName: 'Primary', label: 'Play' }],
    },
    storyExport: 'Primary',
    tokens: ['--po-bg'],
  });
  expect(fs.openBinaryReader.mock.calls.map(([name]) => name)).toEqual([
    '/repo/target.json',
    '/repo/Button.stories.tsx',
  ]);
});
it('verifies source only, never approves fidelity or mutates mockup', async () => {
  const { ops, data } = fixture();
  const target = data.get('/repo/target.json');
  const report = await ops.check({ targetPath: 'target.json' }, signal);
  expect(report.status).toBe('incomplete');
  data.set('/repo/report.json', JSON.stringify(report));
  expect((await ops.verify({ reportPath: 'report.json' }, signal)).current).toBe(true);
  data.set('/repo/Button.stories.tsx', 'export const Primary = {};');
  expect((await ops.verify({ reportPath: 'report.json' }, signal)).current).toBe(false);
  expect(ops.capabilities.fidelity).toBe('BLOCKED');
  expect(data.get('/repo/target.json')).toBe(target);
});
it('rejects execution, traversal, and excessive evidence', async () => {
  const { ops, data } = fixture();
  await expect(
    ops.preview({ appPath: '.', storyPath: 'Button.stories.tsx', storyExport: 'Primary' }, signal),
  ).rejects.toMatchObject({ code: 'capability_unavailable' });
  await expect(ops.metadata({ storyPath: '../escape.stories.ts' }, signal)).rejects.toThrow('workspace');
  data.set(
    '/repo/report.json',
    JSON.stringify({ version: 1, target: {}, fingerprints: Array(257).fill({ path: 'x' }) }),
  );
  await expect(ops.verify({ reportPath: 'report.json' }, signal)).rejects.toThrow('fingerprints');
  data.set('/repo/target.json', ' '.repeat(512 * 1024 + 1));
  await expect(ops.discover({ targetPath: 'target.json' }, signal)).rejects.toThrow('byte limit');
});
it('advertises only static operations and refuses build, preview and render before opening files', async () => {
  const { ops, fs } = fixture();
  const namespace = portableDesignNamespace('fixture', ops);
  const run = { sessionId: 'fixture', signal, onDispose: vi.fn() };
  expect(namespace.portable).toBe(true);
  const design = namespace.bind(run) as Record<string, () => Promise<unknown>>;
  expect(await design.capabilities!()).toEqual({
    operations: ['discover', 'metadata', 'check', 'verify'],
    fidelity: 'BLOCKED',
  });
  // Compatibility stubs reject before doing work. They are not discoverable capabilities.
  const unavailable = [
    'build',
    'preview',
    'componentVisual',
    'render',
    'cssClasses',
    'themes',
    'sharedComponents',
    'appComponents',
    'review',
    'reviewStatus',
    'reviewPending',
    'reviewDisposition',
    'requestTargetApproval',
    'applyStyleRuleProposal',
    'restart',
  ];
  for (const variant of [run, { ...run, caller: 'child' as const, child: { cwd: '.', environment: {} } }]) {
    const members = namespace.bind(variant) as Record<string, () => Promise<unknown>>;
    for (const operation of unavailable) {
      if (
        'child' in variant &&
        ['reviewPending', 'reviewDisposition', 'requestTargetApproval', 'applyStyleRuleProposal', 'restart'].includes(
          operation,
        )
      )
        expect(members[operation]).toBeUndefined();
      else await expect(members[operation]!()).rejects.toMatchObject({ code: 'capability_unavailable', operation });
    }
    assertCodemodeContract({
      namespace: {
        ...namespace,
        bind: () => Object.fromEntries(Object.entries(members).filter(([key]) => !unavailable.includes(key))),
      },
      run: variant,
      examples: `async function inspectReport() {
      const { report } = await design.verify({ reportPath: 'report.json' });
      const status: 'ready' | 'not-ready' | 'incomplete' = report.status;
      return report.violations.map(finding => finding.message);
    }
    // @ts-expect-error Portable checks cannot write a report.
    design.check({targetPath:'target.json', reportPath:'report.json'});`,
    });
  }
  expect(fs.openBinaryReader).not.toHaveBeenCalled();
});

it('mounts the portable session, follows code mode and unregisters on close', async () => {
  const { fs } = fixture();
  const session = await PoServerScope.open('session');
  const dispose = vi.fn();
  const register = vi.fn((_source: string, _namespace: PoCodemodeNamespace) => ({ dispose }));
  try {
    const context = { scope: 'session', sessionId: 'fixture', cwd: '/repo', workspaceRoot: '/repo', environment: {} };
    await session.serve({
      host: { scope: 'session', context } as unknown as PoServerHostService,
      platform: {
        homeDirectory: '/home',
        env: () => ({ ...fs, cleanup: async () => undefined }),
      } as unknown as PoPlatform,
    });
    await session.bind(PoHeadlessHost, { context, assertActive: vi.fn() } as unknown as PoHeadlessHostService);
    const notices: string[] = [];
    expect(
      await session.install([serverPlugin], { onNotice: (message) => notices.push(message) }),
      notices.join('\n'),
    ).toContain(serverPlugin.name);
    expect(session.resolve(DESIGN_CAPABILITIES_CONTRACT)?.fidelity).toBe('BLOCKED');
    await session.bind(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);
    expect(register).toHaveBeenCalledWith(
      serverPlugin.name,
      expect.objectContaining({ name: 'design', portable: true }),
    );
    const design = register.mock.calls[0]![1].bind({ sessionId: 'fixture', signal, onDispose: vi.fn() }) as Record<
      string,
      (input: unknown) => Promise<unknown>
    >;
    await expect(design.discover!({ targetPath: 'target.json' })).resolves.toMatchObject({ storyExport: 'Primary' });
    await expect(design.render!({})).rejects.toMatchObject({ code: 'capability_unavailable' });
  } finally {
    await session.dispose();
  }
  expect(dispose).toHaveBeenCalledTimes(1);
});
