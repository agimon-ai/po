import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { describe, expect, it, vi } from 'vitest';

import { createVideoEditorNamespace } from '../../src/services/videoEditorNamespace';
import type { PoVideoEditorService } from '../../src/services/videoEditorService/contract';

function stubService(): PoVideoEditorService {
  return {
    status: vi.fn(() => ({ sessionId: 'sess-1', state: 'ready' as const, studios: [] })),
    context: vi.fn(async ({ path }) => ({
      path,
      projectId: 'p1',
      studioUrl: 'http://127.0.0.1:4312/#project/p1',
      previewUrl: 'http://127.0.0.1:4312/api/projects/p1/preview/comp/a.hyperframes.html',
      signature: 's1',
      sourceSha256: 'a'.repeat(64),
      selection: null,
      selectionUpdatedAt: null,
      timeline: { durationSeconds: 2, fps: 30, width: 1920, height: 1080, shots: [] },
    })),
    frame: vi.fn(async () => ({ data: new Uint8Array([1]), contentType: 'image/png' as const })),
    lint: vi.fn(async () => ({ errors: 0, warnings: 0, findings: [] })),
    render: vi.fn(async ({ path }) => ({
      path: `${path}.mp4`,
      jobId: 'j1',
      fps: 30,
      seconds: 1,
      bytes: 1,
      audioLoweredDb: null,
    })),
    stills: vi.fn(async () => ({ fps: 30, stills: [{ frame: 0, timeSeconds: 0, path: 'stills/frame-000000.png' }] })),
    startRender: vi.fn(),
    renderStatus: vi.fn(async () => null),
    cancelRender: vi.fn(async () => null),
    createProject: vi.fn(async () => ({
      path: 'artifact:videos/launch/launch.hyperframes.html',
      folder: 'videos/launch',
      slug: 'launch',
      files: ['artifact:videos/launch/launch.hyperframes.html'],
    })),
    listAssets: vi.fn(async ({ path }) => ({
      path,
      sourceSha256: 'a'.repeat(64),
      assets: [],
      assetsTruncated: false,
      renders: [],
      rendersTruncated: false,
    })),
    importAsset: vi.fn(async ({ path, source, targetName }) => ({
      status: 'copied' as const,
      name: targetName ?? 'hero.png',
      href: `assets/${targetName ?? 'hero.png'}`,
      path: `${path.slice(0, path.lastIndexOf('/') + 1)}assets/${targetName ?? 'hero.png'}`,
      source,
      kind: 'image' as const,
      size: 128,
    })),
    theme: vi.fn(async () => null),
    stop: vi.fn(async () => ({ stopped: true })),
  };
}

describe('videoEditorNamespace', () => {
  it('validates arguments, enforces session identity, and stops after run disposal', async () => {
    const service = stubService();
    const ns = createVideoEditorNamespace({
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      service,
      assertAvailable: () => undefined,
    });

    const onDisposeCallbacks: (() => void)[] = [];
    expect(() =>
      ns.bind({
        sessionId: 'wrong',
        signal: new AbortController().signal,
        onDispose: () => undefined,
      } as never),
    ).toThrow(/different session/);

    assertCodemodeContract({
      namespace: ns,
      run: { sessionId: 'sess-1', signal: new AbortController().signal, onDispose: () => undefined },
    });
    const members = ns.bind({
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      onDispose: (fn: () => void) => onDisposeCallbacks.push(fn),
    } as never) as Record<string, (arg?: unknown) => Promise<unknown>>;

    expect(await members.status()).toEqual({ sessionId: 'sess-1', state: 'ready', studios: [] });
    await expect(members.context(null)).rejects.toThrow(/takes one object/);
    expect(await members.render({ path: 'a.hyperframes.html' })).toMatchObject({ jobId: 'j1' });
    await expect(members.status({ extra: 1 })).rejects.toThrow(/does not accept/);
    await expect(members.context({ path: 'a.hyperframes.html', bad: 1 })).rejects.toThrow(/does not accept/);
    expect(await members.lint({ path: 'a.hyperframes.html' })).toEqual({ errors: 0, warnings: 0, findings: [] });
    expect(await members.render({ path: 'a.hyperframes.html', quality: 'draft' })).toMatchObject({ jobId: 'j1' });
    expect(await members.stills({ path: 'a.hyperframes.html', frames: [0] })).toMatchObject({ fps: 30 });
    expect(await members.assets({ path: 'a.hyperframes.html' })).toMatchObject({
      path: 'a.hyperframes.html',
      assets: [],
    });
    expect(
      await members.importAsset({ path: 'videos/a/a.hyperframes.html', source: 'artifact:hero.png' }),
    ).toMatchObject({
      status: 'copied',
      href: 'assets/hero.png',
    });
    expect(await members.theme({ path: 'a.hyperframes.html' })).toBeNull();
    expect(await members.stop({ path: 'a.hyperframes.html' })).toEqual({ stopped: true });

    // Human approval policy on importAsset must name source, destination, scope, and distinguish targetName retries.
    const policy = ns.approval?.importAsset;
    expect(policy?.requirement).toBe('human');
    const first = policy?.resolve?.([{ path: 'videos/a/a.hyperframes.html', source: 'artifact:hero.png' }]);
    const retry = policy?.resolve?.([
      { path: 'videos/a/a.hyperframes.html', source: 'artifact:hero.png', targetName: 'hero-2.png' },
    ]);
    expect(first).not.toEqual(retry);
    const described = await policy?.describe({ path: 'videos/a/a.hyperframes.html', source: 'artifact:hero.png' });
    expect(described?.summary).toContain('Repository');
    expect(described?.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Source', value: 'artifact:hero.png' }),
        expect.objectContaining({ label: 'Destination', value: 'videos/a/assets/hero.png' }),
        expect.objectContaining({ label: 'Destination scope', value: 'Repository workspace' }),
      ]),
    );

    for (const cb of onDisposeCallbacks) cb();
    await expect(members.status()).rejects.toThrow(/disposed/);
  });
});
