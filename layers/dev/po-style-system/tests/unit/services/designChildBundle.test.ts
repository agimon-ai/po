import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeCall, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-style-system-tooling', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-style-system-tooling')>()),
  MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION: 7680,
}));

import { createChildRootBundles, resolveChildRoot } from '../../../src/services/childRootBundles';
import {
  createDesignNamespace,
  DESIGN_ACCESS,
  type DesignChildScope,
  type DesignRenderer,
} from '../../../src/services/designNamespace';
import type { DesignOperations } from '../../../src/services/designOperations/type';
import { createSharedResourcePool } from '../../../src/services/sharedResources';

const realFs = {
  canonicalPath: async (value: string) => {
    try {
      return { ok: true, value: realpathSync(value) };
    } catch {
      return { ok: false, error: { code: 'not_found' } };
    }
  },
} as unknown as FileSystem;

const temporary: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function tempDir() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'po-style-child-')));
  temporary.push(directory);
  return directory;
}

describe('child root resolution', () => {
  it('uses the parent root inside it and the git worktree root outside it', async () => {
    const parent = tempDir();
    mkdirSync(path.join(parent, 'pkg'));
    expect(await resolveChildRoot(realFs, parent, path.join(parent, 'pkg'), path)).toBe(parent);
    const worktree = tempDir();
    writeFileSync(path.join(worktree, '.git'), 'gitdir: /elsewhere\n');
    mkdirSync(path.join(worktree, 'app', 'src'), { recursive: true });
    expect(await resolveChildRoot(realFs, parent, path.join(worktree, 'app', 'src'), path)).toBe(worktree);
    const loose = tempDir();
    await expect(resolveChildRoot(realFs, parent, loose, path)).rejects.toThrow(
      'not inside the workspace or a git worktree',
    );
  });
});

function bundleFixture(idleMs = 1000) {
  const pool = createSharedResourcePool();
  const create = vi.fn((root: string) => ({ root, renderer: { id: Symbol(root) } }));
  const dispose = vi.fn();
  const bundles = createChildRootBundles({
    pool,
    environmentKey: (env) => JSON.stringify(env),
    create,
    dispose,
    idleMs,
  });
  return { pool, create, dispose, bundles };
}

describe('child root bundles', () => {
  const signal = new AbortController().signal;
  it('keeps one warm bundle across sequential calls and releases it when idle, leaving the parent lease', async () => {
    vi.useFakeTimers();
    const { pool, create, dispose, bundles } = bundleFixture();
    const parentDispose = vi.fn();
    const parentLease = await pool.lease('po-style-system/warm-renderer', () => 'parent', parentDispose);
    const first = await bundles.use('/wt', {}, signal, async (bundle) => bundle.renderer);
    const second = await bundles.use('/wt', {}, signal, async (bundle) => bundle.renderer);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    expect(bundles.size).toBe(0);
    expect(parentDispose).not.toHaveBeenCalled();
    await parentLease.release();
    expect(parentDispose).toHaveBeenCalledOnce();
  });

  it('releases nested renderer leases on failed setup, idle eviction and close', async () => {
    vi.useFakeTimers();
    const release = vi.fn();
    let fail = true;
    const bundles = createChildRootBundles({
      pool: createSharedResourcePool(),
      environmentKey: () => 'env',
      create: async (root, _environment, resources, key) => {
        const renderer = await resources.acquire(['renderer', root, key], () => ({}), release);
        if (fail) throw new Error('setup failed');
        return renderer;
      },
      dispose: vi.fn(),
      idleMs: 100,
    });
    const use = () => bundles.use('/wt', {}, signal, async (renderer) => renderer);
    await expect(use()).rejects.toThrow('setup failed');
    expect(release).toHaveBeenCalledOnce();
    fail = false;
    const first = await use();
    await vi.advanceTimersByTimeAsync(100);
    expect(release).toHaveBeenCalledTimes(2);
    expect(await use()).not.toBe(first);
    await bundles.close();
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('refuses a fifth checkout, and session close releases every bundle', async () => {
    const { dispose, bundles } = bundleFixture();
    for (const root of ['/a', '/b', '/c', '/d']) await bundles.use(root, {}, signal, async () => undefined);
    await expect(bundles.use('/e', {}, signal, async () => undefined)).rejects.toThrow('at most 4 subagent checkouts');
    await bundles.close();
    expect(dispose).toHaveBeenCalledTimes(4);
    await expect(bundles.use('/a', {}, signal, async () => undefined)).rejects.toThrow('disposed');
  });

  it('releases a lease that finishes opening after the session closed', async () => {
    const pool = createSharedResourcePool();
    let finish!: (value: string) => void;
    const dispose = vi.fn();
    const bundles = createChildRootBundles({
      pool,
      environmentKey: () => 'k',
      create: () => new Promise<string>((resolve) => (finish = resolve)),
      dispose,
    });
    const pending = bundles.use('/wt', {}, signal, async () => undefined);
    await Promise.resolve();
    const closing = bundles.close();
    finish('bundle');
    await expect(pending).rejects.toThrow('disposed');
    await closing;
    expect(dispose).toHaveBeenCalledExactlyOnceWith('bundle');
  });
});

describe('design namespace in a subagent', () => {
  const pathFs = {
    canonicalPath: vi.fn(async (value: string) => ({ ok: true, value: path.resolve(value) })),
  } as unknown as FileSystem;
  function childFixture(bigImage = 'AAAA') {
    const parentRenderer: DesignRenderer = { call: vi.fn(), restart: vi.fn() };
    const childRenderer: DesignRenderer = {
      call: vi.fn(async () => ({ text: 'ok', images: [{ data: bigImage, mimeType: 'image/png' }], isError: false })),
      restart: vi.fn(),
    };
    const operations = {
      metadata: vi.fn(async (input: unknown) => input),
      check: vi.fn(),
      verify: vi.fn(),
      preview: vi.fn(async (input: Record<string, unknown>) => ({ ...input, handle: 'h' })),
    } as unknown as DesignOperations;
    const parentOperations = { metadata: vi.fn() } as unknown as DesignOperations;
    const scope: DesignChildScope = { workspaceRoot: '/wt', cwd: '/wt/app', renderer: childRenderer, operations };
    const childScope = vi.fn(
      async (_child: unknown, _signal: AbortSignal, work: (s: DesignChildScope) => Promise<unknown>) => work(scope),
    ) as never;
    const namespace = createDesignNamespace(parentRenderer, {
      sessionId: 's1',
      workspaceRoot: '/repo',
      cwd: '/repo',
      fs: pathFs,
      path,
      operations: parentOperations,
      childScope,
    });
    const recorded: PoCodemodeCall[] = [];
    const emitImage = vi.fn(() => ({ emitted: true as const }));
    const run: PoCodemodeRun = {
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose: vi.fn(),
      caller: 'child',
      bounded: true,
      child: { cwd: '/wt/app', environment: {} },
      record: (call) => recorded.push(call),
      emitImage,
    };
    const design = namespace.bind(run) as Record<string, (input?: unknown) => Promise<unknown>>;
    return { run, design, parentRenderer, childRenderer, operations, parentOperations, recorded, emitImage, namespace };
  }

  it('declares child access and leaves restart main-only and unbound', () => {
    const { design, namespace, run } = childFixture();
    expect(namespace.portable).toBe(true);
    expect(namespace.access).toBe(DESIGN_ACCESS);
    expect(DESIGN_ACCESS.members.restart).toEqual({ caller: 'main', effect: 'write' });
    expect(design.restart).toBeUndefined();
    // Discovery projects away the main-only member before binding a child run.
    const declarations = namespace.declarations.replace(
      /^ +(?:reviewPending|reviewDisposition|requestTargetApproval|applyStyleRuleProposal|restart)\(.*$/gmu,
      '',
    );
    for (const name of ['reviewPending', 'reviewDisposition', 'requestTargetApproval', 'applyStyleRuleProposal'])
      expect(name in design).toBe(false);
    assertCodemodeContract({
      namespace: { ...namespace, declarations },
      run,
      examples: `// @ts-expect-error Children cannot restart the shared renderer.
    design.restart();`,
    });
  });

  it('renders against the child bundle and resolves metadata and preview in the worktree', async () => {
    const { design, childRenderer, parentRenderer, operations, parentOperations } = childFixture();
    await design.componentVisual!({ componentName: 'Components/Button', appPath: '.' });
    await design.componentVisual!({ componentName: 'Components/Button', appPath: '.' });
    expect(childRenderer.call).toHaveBeenCalledTimes(2);
    expect(vi.mocked(childRenderer.call).mock.calls[0]![1].appPath).toBe('/wt/app');
    expect(parentRenderer.call).not.toHaveBeenCalled();
    await expect(design.metadata!({ storyPath: 'Button.stories.tsx' })).resolves.toEqual({
      storyPath: '/wt/app/Button.stories.tsx',
    });
    await design.preview!({ appPath: '.', storyPath: 'B.stories.tsx', storyExport: 'Main' });
    expect(vi.mocked(operations.preview).mock.calls[0]![0]).toMatchObject({ appPath: '/wt/app' });
    expect(parentOperations.metadata).not.toHaveBeenCalled();
    await expect(design.metadata!({ storyPath: '../../repo/secret.stories.tsx' })).rejects.toThrow(
      'must remain inside the workspace root',
    );
  });

  it('records the full render, then returns a large render through emitImage', async () => {
    const big = 'A'.repeat(1.5 * 1024 * 1024);
    const { design, recorded, emitImage } = childFixture(big);
    const result = (await design.componentVisual!({ componentName: 'Components/Button', appPath: '.' })) as {
      images: unknown[];
    };
    expect(result.images).toEqual([]);
    expect(JSON.stringify(result).length).toBeLessThan(1024);
    expect(emitImage).toHaveBeenCalledExactlyOnceWith({ data: big, mimeType: 'image/png' });
    expect(recorded[0]!.result!.content).toEqual([{ type: 'image', data: big, mimeType: 'image/png' }]);
  });
});
