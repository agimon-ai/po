import path from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-style-system-tooling', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-style-system-tooling')>()),
  MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION: 7680,
}));

import {
  createDesignNamespace,
  type DesignNamespaceOptions,
  type DesignRenderer,
} from '../../../src/services/designNamespace';
import type { DesignOperations } from '../../../src/services/designOperations/type';

const run = { sessionId: 's1', signal: new AbortController().signal, onDispose: vi.fn() };
const valid: Record<string, Record<string, unknown> | undefined> = {
  componentVisual: { componentName: 'Components/Button', appPath: './app', storyName: 'Playground' },
  cssClasses: { appPath: 'app' },
  themes: { appPath: 'app' },
  sharedComponents: undefined,
  appComponents: { appPath: 'app' },
  metadata: { storyPath: 'Button.stories.tsx' },
  check: { targetPath: 'target.json', reportPath: 'report.json' },
  verify: { reportPath: 'report.json' },
  preview: { appPath: 'app', storyPath: 'Button.stories.tsx', storyExport: 'Playground' },
  review: { artifactId: 'a' },
  reviewStatus: { artifactId: 'a' },
  reviewPending: {},
  reviewDisposition: { reviewId: 'r', reviewRevision: 1, findingId: 'f', status: 'blocked' },
  requestTargetApproval: { artifactId: 'a', summary: 'test', impact: 'test' },
  applyStyleRuleProposal: {},
  restart: undefined,
};

function fixture(overrides: Partial<DesignNamespaceOptions> = {}) {
  const renderer: DesignRenderer = {
    call: vi.fn(async () => ({ text: 'ok', images: [{ data: 'AAAA', mimeType: 'image/png' }], isError: false })),
    restart: vi.fn(async () => undefined),
  };
  const operations = Object.fromEntries(
    ['metadata', 'check', 'verify', 'preview'].map((method) => [
      method,
      vi.fn(async () => ({ value: 'ok', handle: 'disposed' })),
    ]),
  ) as unknown as DesignOperations;
  const options: DesignNamespaceOptions = {
    sessionId: 's1',
    workspaceRoot: '/repo',
    cwd: '/repo',
    fs: {
      canonicalPath: vi.fn(async (value: string) => ({ ok: true, value: path.resolve(value) })),
    } as unknown as FileSystem,
    path,
    operations,
    ...overrides,
  };
  const namespace = createDesignNamespace(renderer, options);
  return {
    namespace,
    renderer,
    operations,
    options,
    design: namespace.bind(run) as Record<string, (input: unknown) => Promise<unknown>>,
  };
}

describe('design namespace', () => {
  it('binds exactly the declared methods on a null-prototype object', () => {
    const { namespace, design } = fixture();
    expect(Object.getPrototypeOf(design)).toBeNull();
    expect(Object.keys(design).sort()).toEqual(Object.keys(valid).sort());
    for (const name of Object.keys(valid)) expect(namespace.declarations).toContain(`${name}(`);
    expect(namespace.portable).toBe(true);
  });

  it('refuses a foreign session before exposing any methods', () => {
    const { namespace } = fixture();
    expect(() => namespace.bind({ ...run, sessionId: 'another' })).toThrow('another session');
  });

  it('resolves app paths from the owning cwd and publishes exact render bytes once', async () => {
    const onVisual = vi.fn(async (_input: unknown, _result: unknown, _signal: AbortSignal) => ({
      warnings: ['No disk'],
    }));
    const { renderer, design } = fixture({ onVisual });
    await expect(design.componentVisual!(valid.componentVisual)).resolves.toEqual({
      text: 'ok',
      images: [{ data: 'AAAA', mimeType: 'image/png' }],
      warnings: ['No disk'],
    });
    expect(renderer.call).toHaveBeenCalledExactlyOnceWith(
      'get_component_visual',
      {
        componentName: 'Components/Button',
        appPath: '/repo/app',
        storyName: 'Playground',
      },
      expect.any(AbortSignal),
    );
    expect(vi.mocked(renderer.call).mock.calls[0]![2]!.aborted).toBe(false);
    expect(onVisual).toHaveBeenCalledOnce();
    expect(onVisual.mock.calls[0]?.[1]).toEqual({ text: 'ok', images: [{ data: 'AAAA', mimeType: 'image/png' }] });
  });

  it('renders in the scheme the person sees when darkMode is omitted, and an explicit darkMode wins', async () => {
    const { renderer, design } = fixture({ colorScheme: () => 'dark' });
    await design.componentVisual!(valid.componentVisual);
    await design.componentVisual!({ ...valid.componentVisual, darkMode: false });
    const calls = vi.mocked(renderer.call).mock.calls.map(([, input]) => input.darkMode);
    expect(calls).toEqual([true, false]);
  });
  it('returns the screenshot path from the renderer text, which is JSON followed by prose', async () => {
    const { renderer, design } = fixture();
    const text = `${JSON.stringify({ imagePath: '/tmp/style-system/a "b".png', format: 'png' }, null, 2)}\n## Visual Review`;
    vi.mocked(renderer.call).mockResolvedValueOnce({ text, images: [], isError: false });
    await expect(design.componentVisual!(valid.componentVisual)).resolves.toMatchObject({
      imagePath: '/tmp/style-system/a "b".png',
    });
    await expect(design.componentVisual!({ ...valid.componentVisual, theme: 'dark' })).rejects.toThrow(
      "Unknown design input field 'theme'. Allowed: componentName, appPath, storyName, darkMode",
    );
  });

  it('renders a native story in the native app the catalog names', async () => {
    const nativeStoryApp = vi.fn(async (name: string) => (name === 'Ask/Native' ? '/repo/native' : undefined));
    const { renderer, design } = fixture({ nativeStoryApp });
    await design.componentVisual!({ componentName: 'Ask/Native', appPath: 'plugin' });
    await design.componentVisual!({ componentName: 'Components/Button', appPath: 'plugin' });
    expect(nativeStoryApp).toHaveBeenCalledWith('Ask/Native', '/repo/plugin');
    expect(vi.mocked(renderer.call).mock.calls.map(([, input]) => input.appPath)).toEqual([
      '/repo/native',
      '/repo/plugin',
    ]);
  });

  it('preserves render output and explains persistence failures', async () => {
    const { design } = fixture({
      onVisual: vi.fn(async () => {
        throw new Error('disk full');
      }),
    });
    await expect(design.componentVisual!(valid.componentVisual)).resolves.toMatchObject({
      images: [{ data: 'AAAA' }],
      warnings: [expect.stringContaining('disk full')],
    });
  });

  it('returns detached render results and structured operation results without disposed handles', async () => {
    const { design, renderer } = fixture();
    const shot = (await design.componentVisual!(valid.componentVisual)) as { images: { data: string }[] };
    shot.images[0]!.data = 'changed';
    expect((await renderer.call('get_component_visual', {})).images[0]!.data).toBe('AAAA');
    expect(await design.preview!(valid.preview)).toEqual({ value: 'ok' });
  });

  it('restarts the warm renderer on request', async () => {
    const { design, renderer } = fixture();
    await expect(design.restart!(undefined)).resolves.toBeUndefined();
    expect(renderer.restart).toHaveBeenCalledOnce();
  });

  it('throws renderer failures instead of publishing an image', async () => {
    const onVisual = vi.fn();
    const { design, renderer } = fixture({ onVisual });
    vi.mocked(renderer.call).mockResolvedValue({ text: 'Story missing', images: [], isError: true });
    await expect(design.componentVisual!(valid.componentVisual)).rejects.toThrow('Story missing');
    expect(onVisual).not.toHaveBeenCalled();
  });

  it('reports each call to exec for the design tool card, pictures kept and renderer text dropped', async () => {
    const record = vi.fn();
    const { namespace, renderer } = fixture({ onVisual: vi.fn(async () => ({ artifacts: [{ id: 'r1' }] })) as never });
    const design = namespace.bind({ ...run, record }) as Record<string, (input: unknown) => Promise<unknown>>;
    await design.componentVisual!(valid.componentVisual);
    vi.mocked(renderer.call).mockResolvedValueOnce({ text: 'boom', images: [], isError: true });
    await expect(design.themes!(valid.themes)).rejects.toThrow('boom');
    expect(record.mock.calls.map(([call]) => call)).toEqual([
      expect.objectContaining({
        name: 'design.componentVisual',
        tool: 'design',
        args: valid.componentVisual,
        ok: true,
        result: {
          content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
          details: { member: 'componentVisual', artifacts: [{ id: 'r1' }] },
        },
      }),
      expect.objectContaining({ name: 'design.themes', tool: 'design', ok: false, error: 'boom' }),
    ]);
  });

  it.each([
    ['componentVisual', { componentName: 'X', appPath: 'app', width: 0 }],
    ['componentVisual', { componentName: 'X', appPath: 'app', width: 7681 }],
    ['componentVisual', { componentName: 'X', appPath: 'app', darkMode: 'yes' }],
    ['sharedComponents', { tags: [''] }],
    ['sharedComponents', { tags: 'shared' }],
    ['appComponents', { appPath: 'app', cursor: 3 }],
    ['cssClasses', { appPath: 'app', category: ['all'] }],
    ['themes', { appPath: 'app', extra: true }],
    ['metadata', { storyPath: 3 }],
    ['check', { targetPath: 'target.json', reportPath: null }],
    ['verify', {}],
    ['preview', { appPath: 'app', storyPath: 'Button.stories.tsx', storyExport: 'not an export' }],
  ])('rejects invalid %s input before dispatch', async (method, input) => {
    const { design, renderer, operations } = fixture();
    await expect(design[method as string]!(input)).rejects.toThrow();
    expect(renderer.call).not.toHaveBeenCalled();
    for (const value of Object.values(operations)) expect(value).not.toHaveBeenCalled();
  });

  it.each(['componentVisual', 'appComponents', 'themes', 'metadata', 'check', 'verify', 'preview'])(
    'rejects escaping %s paths before dispatch',
    async (member) => {
      const { design, renderer, operations } = fixture();
      const input = { ...valid[member] };
      const field =
        member === 'metadata'
          ? 'storyPath'
          : member === 'check'
            ? 'targetPath'
            : member === 'verify'
              ? 'reportPath'
              : 'appPath';
      input[field] = '/other-checkout/private';
      await expect(design[member]!(input)).rejects.toThrow('inside the workspace');
      expect(renderer.call).not.toHaveBeenCalled();
      for (const value of Object.values(operations)) expect(value).not.toHaveBeenCalled();
    },
  );

  describe.each(Object.keys(valid))('%s lifecycle', (member) => {
    it.each(['abort', 'dispose', 'package'])('blocks dispatch after %s', async (end) => {
      const controller = new AbortController();
      const cleanups: (() => void | Promise<void>)[] = [];
      let available = true;
      const { namespace, renderer, operations } = fixture({
        assertAvailable: () => {
          if (!available) throw new Error('Package unavailable');
        },
      });
      const design = namespace.bind({
        sessionId: 's1',
        signal: controller.signal,
        onDispose: (cleanup) => cleanups.push(cleanup),
      }) as Record<string, (input: unknown) => Promise<unknown>>;
      if (end === 'abort') controller.abort(new Error('Run cancelled'));
      else if (end === 'dispose') for (const cleanup of cleanups) await cleanup();
      else available = false;
      await expect(design[member]!(valid[member])).rejects.toThrow(
        end === 'abort' ? 'Run cancelled' : end === 'dispose' ? 'disposed' : 'Package unavailable',
      );
      expect(renderer.call).not.toHaveBeenCalled();
      expect(renderer.restart).not.toHaveBeenCalled();
      for (const value of Object.values(operations)) expect(value).not.toHaveBeenCalled();
    });
  });

  it.each(['abort', 'dispose'])(
    'aborts the renderer signal and rejects a late result after %s without publishing',
    async (end) => {
      const controller = new AbortController();
      const cleanups: (() => void | Promise<void>)[] = [];
      let started!: () => void;
      const dispatched = new Promise<void>((resolve) => {
        started = resolve;
      });
      let complete!: (result: Awaited<ReturnType<DesignRenderer['call']>>) => void;
      const onVisual = vi.fn();
      const { namespace, renderer } = fixture({ onVisual });
      vi.mocked(renderer.call).mockImplementation(() => {
        started();
        return new Promise((resolve) => {
          complete = resolve;
        });
      });
      const design = namespace.bind({
        sessionId: 's1',
        signal: controller.signal,
        onDispose: (cleanup) => cleanups.push(cleanup),
      }) as Record<string, (input: unknown) => Promise<unknown>>;
      const pending = design.componentVisual!(valid.componentVisual);
      await dispatched;
      const rendererSignal = vi.mocked(renderer.call).mock.calls[0]![2]!;
      expect(rendererSignal).toBeInstanceOf(AbortSignal);
      expect(rendererSignal.aborted).toBe(false);
      if (end === 'abort') controller.abort(new Error('Run cancelled'));
      else for (const cleanup of cleanups) await cleanup();
      expect(rendererSignal.aborted).toBe(true);
      expect(rendererSignal.reason.message).toContain(end === 'abort' ? 'Run cancelled' : 'disposed');
      expect(controller.signal.aborted).toBe(end === 'abort');
      complete({ text: 'late', images: [], isError: false });
      await expect(pending).rejects.toThrow(end === 'abort' ? 'Run cancelled' : 'disposed');
      expect(onVisual).not.toHaveBeenCalled();
    },
  );

  it('aborts the publication signal when its exec binding is disposed', async () => {
    const cleanups: (() => void | Promise<void>)[] = [];
    let entered!: () => void;
    const publishing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let complete!: () => void;
    let publicationSignal!: AbortSignal;
    const onVisual = vi.fn(async (_input: unknown, _result: unknown, signal: AbortSignal) => {
      publicationSignal = signal;
      entered();
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      signal.throwIfAborted();
      return {};
    });
    const { namespace } = fixture({ onVisual });
    const design = namespace.bind({ ...run, onDispose: (cleanup) => cleanups.push(cleanup) }) as Record<
      string,
      (input: unknown) => Promise<unknown>
    >;
    const pending = design.componentVisual!(valid.componentVisual);
    await publishing;
    for (const cleanup of cleanups) await cleanup();
    expect(publicationSignal.aborted).toBe(true);
    complete();
    await expect(pending).rejects.toThrow('disposed');
  });
});

it('matches the discovery contract', () => {
  assertCodemodeContract({ namespace: fixture().namespace, run });
});
