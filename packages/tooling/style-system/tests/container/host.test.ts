import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { StyleSystemServices } from '../../src/container';
import {
  createContainer,
  createStyleSystemModule,
  makeStyleSystemHostLayer,
  STYLE_SYSTEM_TYPES,
  type StyleSystemHost,
} from '../../src';
import { AppComponentsService } from '../../src/services/AppComponentsService';
import { ComponentRendererService } from '../../src/services/ComponentRendererService';
import { StoriesIndexService } from '../../src/services/StoriesIndexService';
import { StoryPreviewService } from '../../src/services/StoryPreviewService';
import { createWarmStoryRenderer } from '../../src/services/WarmStoryRenderer';

function makeSpyHost(overrides: Partial<StyleSystemHost['fs']> = {}): StyleSystemHost {
  const base = createNodeStyleSystemHost();
  return {
    fs: { ...base.fs, ...overrides },
    path: { ...base.path },
    os: { ...base.os },
  };
}

describe('StyleSystemHost DI wiring', () => {
  it('injects host from Effect layer into createStyleSystemModule consumers', async () => {
    const access = vi.fn().mockRejectedValue(new Error('missing'));
    const realpath = vi.fn().mockResolvedValue('/virtual/root');
    const host = makeSpyHost({ access, realpath });

    const runtime = ManagedRuntime.make(
      createStyleSystemModule({ workspaceRoot: '/virtual/root' }).pipe(Layer.provide(makeStyleSystemHostLayer(host))),
    );
    try {
      const graph = await runtime.runPromise(StyleSystemServices);
      expect(graph.singletons.get(STYLE_SYSTEM_TYPES.StyleSystemHost)).toEqual(host);

      const appComponents = graph.transients.get(STYLE_SYSTEM_TYPES.AppComponentsService)!() as AppComponentsService;
      await expect(appComponents.listComponents({ appPath: 'apps/demo' })).rejects.toThrow('App path does not exist');
      expect(access).toHaveBeenCalledWith('/virtual/root/apps/demo');

      const storiesIndex = graph.transients.get(STYLE_SYSTEM_TYPES.StoriesIndexService)!() as StoriesIndexService;
      expect(() => storiesIndex.getComponentByFilePath('a.stories.tsx')).not.toThrow();
    } finally {
      await runtime.dispose();
    }
  });

  it('injects host from createContainer options into resolved services', async () => {
    const access = vi.fn().mockRejectedValue(new Error('missing'));
    const host = makeSpyHost({ access });
    const container = createContainer({ workspaceRoot: '/virtual/root', host });

    expect(container.get(STYLE_SYSTEM_TYPES.StyleSystemHost)).toBe(host);
    const appComponents = container.get<AppComponentsService>(STYLE_SYSTEM_TYPES.AppComponentsService);
    await expect(appComponents.listComponents({ appPath: 'apps/web' })).rejects.toThrow('App path does not exist');
    expect(access).toHaveBeenCalledWith('/virtual/root/apps/web');

    const rendererFactory = container.get<
      (config: { type: 'tailwind'; cssFiles: string[] }, appPath: string) => ComponentRendererService
    >(STYLE_SYSTEM_TYPES.RendererFactory);
    const renderer = rendererFactory({ type: 'tailwind', cssFiles: [] }, 'apps/web');
    expect(renderer).toBeDefined();
    await expect(Effect.runPromise(Effect.tryPromise(() => renderer.cleanup(0)))).resolves.toBeUndefined();
  });

  it('allows overriding StyleSystemHost via container.rebind', async () => {
    const first = makeSpyHost();
    const second = makeSpyHost({ access: vi.fn().mockRejectedValue(new Error('missing')) });
    const container = createContainer({ workspaceRoot: '/virtual/root', host: first });
    container.rebind(STYLE_SYSTEM_TYPES.StyleSystemHost).toConstantValue(second);

    expect(container.get(STYLE_SYSTEM_TYPES.StyleSystemHost)).toBe(second);
    const appComponents = container.get<AppComponentsService>(STYLE_SYSTEM_TYPES.AppComponentsService);
    await expect(appComponents.listComponents({ appPath: 'apps/rebound' })).rejects.toThrow('App path does not exist');
    expect(second.fs.access).toHaveBeenCalledWith('/virtual/root/apps/rebound');
  });

  it('fails explicitly when consumers run without an injected host', async () => {
    const appComponents = new AppComponentsService({}, '/virtual/root');
    await expect(appComponents.listComponents({ appPath: 'apps/demo' })).rejects.toThrow(
      'AppComponentsService requires an injected StyleSystemHost.',
    );

    const storiesIndex = new StoriesIndexService({ workspaceRoot: '/virtual/root' });
    await expect(storiesIndex.initialize()).rejects.toThrow(
      'StoriesIndexService requires an injected StyleSystemHost.',
    );

    const renderer = new ComponentRendererService({ type: 'tailwind', cssFiles: [] }, 'apps/demo');
    await expect(renderer.cleanup(0)).rejects.toThrow('ComponentRendererService requires an injected StyleSystemHost.');

    const preview = new StoryPreviewService({ workspaceRoot: '/virtual/root' });
    await expect(
      preview.build({ appPath: 'apps/demo', storyFilePath: 'Button.stories.tsx', storyExport: 'Default' }),
    ).rejects.toThrow('StoryPreviewService requires an injected StyleSystemHost.');

    const warm = createWarmStoryRenderer({ workspaceRoot: '/virtual/root' });
    await expect(warm.call('list_shared_components', { appPath: 'apps/demo' })).rejects.toThrow(
      'WarmStoryRenderer requires an injected StyleSystemHost.',
    );
    await warm.dispose();
  });
});
