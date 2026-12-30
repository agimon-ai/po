import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContainer, STYLE_SYSTEM_TYPES } from '../../src/container';
import { StyleSystemConfigLoader, type DesignSystemConfig } from '../../src/config';
import { GetUiComponentService } from '../../src/services/GetUiComponentService';
import { ChildBundlerService, getBundlerServiceFromConfig } from '../../src/services/BundlerService';
import type { ComponentRendererService } from '../../src/services/ComponentRendererService';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { createWarmStoryRenderer } from '../../src/services/WarmStoryRenderer/WarmStoryRenderer';

describe('IoC Container', () => {
  it('should resolve all tool symbols', () => {
    const container = createContainer();
    expect(container.get(STYLE_SYSTEM_TYPES.ListThemesTool)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.GetCSSClassesTool)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.GetComponentVisualTool)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.ListSharedComponentsTool)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.ListAppComponentsTool)).toBeDefined();
  });

  it('should resolve the style-system config loader as a singleton', () => {
    const container = createContainer();
    const first = container.get(STYLE_SYSTEM_TYPES.StyleSystemConfigLoader);
    expect(first).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.StyleSystemConfigLoader)).toBe(first);
  });

  it('should resolve all service symbols', () => {
    const container = createContainer();
    expect(container.get(STYLE_SYSTEM_TYPES.ThemeServiceFactory)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.CSSClassesServiceFactory)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.StoriesIndexService)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.GetUiComponentService)).toBeDefined();
    expect(container.get(STYLE_SYSTEM_TYPES.AppComponentsService)).toBeDefined();
  });

  it('should resolve factory symbols', () => {
    const container = createContainer();
    const storiesFactory = container.get(STYLE_SYSTEM_TYPES.StoriesIndexFactory);
    const rendererFactory = container.get(STYLE_SYSTEM_TYPES.RendererFactory);
    expect(typeof storiesFactory).toBe('function');
    expect(typeof rendererFactory).toBe('function');
  });

  it('should return singleton for factory services', () => {
    const container = createContainer();
    const a = container.get(STYLE_SYSTEM_TYPES.ThemeServiceFactory);
    const b = container.get(STYLE_SYSTEM_TYPES.ThemeServiceFactory);
    expect(a).toBe(b);
  });

  it('should return singleton for tools', () => {
    const container = createContainer();
    const a = container.get(STYLE_SYSTEM_TYPES.ListThemesTool);
    const b = container.get(STYLE_SYSTEM_TYPES.ListThemesTool);
    expect(a).toBe(b);
  });

  it('should return new instance for transient services', () => {
    const container = createContainer();
    const a = container.get(STYLE_SYSTEM_TYPES.StoriesIndexService);
    const b = container.get(STYLE_SYSTEM_TYPES.StoriesIndexService);
    expect(a).not.toBe(b);
  });

  it('should pass defaultThemePath config to container', () => {
    const container = createContainer({ defaultThemePath: 'test/path.css' });
    const themePath = container.get<string | undefined>(STYLE_SYSTEM_TYPES.DefaultThemePath);
    expect(themePath).toBe('test/path.css');
  });
});

describe('session-owned tooling workspaces', () => {
  const directories: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
  });

  async function workspace(label: string, tag: string, count = 2) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'style-system-owner-')));
    directories.push(root);
    const appPath = path.join(root, 'apps', 'client');
    await fs.mkdir(appPath, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: label, private: true })),
      fs.writeFile(path.join(appPath, 'package.json'), JSON.stringify({ name: `${label}-app` })),
      fs.writeFile(
        path.join(root, 'style-system.config.yaml'),
        ['root: true', `sharedComponentTags: [${tag}]`, 'defaults:', '  type: tailwind', '  themePath: theme.css'].join(
          '\n',
        ),
      ),
      fs.writeFile(path.join(appPath, 'style-system.config.yaml'), `themeProvider: '@fixture/${label}'\n`),
      fs.writeFile(path.join(root, 'theme.css'), `.${tag} { --color-${tag}: #fff; }`),
      ...Array.from({ length: count }, (_, index) =>
        fs.writeFile(
          path.join(appPath, `${label}${index}.stories.tsx`),
          `const meta = { title: 'Fixture/${label}${index}', tags: ['${tag}'] };\nexport default meta;\nexport const Playground = { render: () => null };\n`,
        ),
      ),
    ]);
    return { root, appPath };
  }

  function sharedResult(text: string): { components: string[]; filteredByTags: string[]; nextCursor?: string } {
    return JSON.parse(text.slice(text.indexOf('{')));
  }

  it('isolates default tags, explicit tags, pagination, app discovery and themes across concurrent checkouts', async () => {
    const [a, b] = await Promise.all([workspace('Alpha', 'alpha', 51), workspace('Beta', 'beta')]);
    const first = createWarmStoryRenderer({ workspaceRoot: a.root, host: createNodeStyleSystemHost() });
    const second = createWarmStoryRenderer({ workspaceRoot: b.root, host: createNodeStyleSystemHost() });
    try {
      const [aPage, bPage] = await Promise.all([
        first.call('list_shared_components', {}),
        second.call('list_shared_components', {}),
      ]);
      expect(aPage.isError).toBe(false);
      expect(bPage.isError).toBe(false);
      const alpha = sharedResult(aPage.text);
      const beta = sharedResult(bPage.text);
      expect(alpha.filteredByTags).toEqual(['alpha']);
      expect(alpha.components).toHaveLength(50);
      expect(alpha.components.every((name) => name.startsWith('Alpha'))).toBe(true);
      expect(beta.filteredByTags).toEqual(['beta']);
      expect(beta.components).toEqual(['Beta0', 'Beta1']);
      expect(
        sharedResult((await first.call('list_shared_components', { cursor: alpha.nextCursor })).text).components,
      ).toHaveLength(1);
      expect(sharedResult((await first.call('list_shared_components', { tags: ['beta'] })).text).components).toEqual(
        [],
      );
      expect(sharedResult((await second.call('list_shared_components', { tags: [] })).text).components).toEqual([
        'Beta0',
        'Beta1',
      ]);
      const app = await second.call('list_app_components', { appPath: 'apps/client' });
      expect(app.isError).toBe(false);
      expect(app.text).toContain('Beta0');
      expect(app.text).not.toContain('Alpha');
      const [themesA, themesB] = await Promise.all([
        first.call('list_themes', { appPath: a.appPath }),
        second.call('list_themes', { appPath: b.appPath }),
      ]);
      expect(themesA.text).toContain('alpha');
      expect(themesA.text).not.toContain('beta');
      expect(themesB.text).toContain('beta');
      const classes = await second.call('get_css_classes', { appPath: b.appPath });
      expect(classes.isError).toBe(false);
      expect(classes.text).toContain('beta');
      await expect(first.call('list_app_components', { appPath: b.appPath })).rejects.toThrow('workspace root');
      const escaping = path.join(a.root, 'outside');
      await fs.symlink(b.appPath, escaping);
      await expect(first.call('list_themes', { appPath: escaping })).rejects.toThrow('workspace root');
      await first.dispose();
      await expect(first.call('list_shared_components', {})).rejects.toThrow('shut down');
      expect(sharedResult((await second.call('list_shared_components', {})).text).components).toEqual([
        'Beta0',
        'Beta1',
      ]);
    } finally {
      await Promise.all([first.dispose(), second.dispose()]);
    }
  });

  it('uses each container config for visual lookup and excludes escaping story symlinks', async () => {
    const [a, b] = await Promise.all([workspace('Alpha', 'alpha'), workspace('Beta', 'beta')]);
    await fs.symlink(path.join(b.appPath, 'Beta0.stories.tsx'), path.join(a.appPath, 'Escaped.stories.tsx'));
    const containers = [a, b].map(({ root }) =>
      createContainer({ host: createNodeStyleSystemHost(), workspaceRoot: root }),
    );
    const renderers = containers.map((container) => {
      const renderer = {
        renderComponent: vi.fn(async () => ({ imagePath: '/fixture.png', width: 10, height: 10 })),
        dispose: vi.fn(),
      };
      const factory = vi.fn(
        (_config: DesignSystemConfig, _appPath: string) => renderer as unknown as ComponentRendererService,
      );
      container.rebind(STYLE_SYSTEM_TYPES.RendererFactory).toConstantValue(factory);
      return { renderer, factory };
    });
    const first = containers[0]!.get<GetUiComponentService>(STYLE_SYSTEM_TYPES.GetUiComponentService);
    const second = containers[1]!.get<GetUiComponentService>(STYLE_SYSTEM_TYPES.GetUiComponentService);
    await Promise.all([
      first.getComponent({ componentName: 'Fixture/Alpha0', appPath: a.appPath, storyName: 'Playground' }),
      second.getComponent({ componentName: 'Fixture/Beta0', appPath: b.appPath, storyName: 'Playground' }),
    ]);
    expect(renderers[0]!.factory.mock.calls[0]?.[0]).toMatchObject({ themeProvider: '@fixture/Alpha' });
    expect(renderers[1]!.factory.mock.calls[0]?.[0]).toMatchObject({ themeProvider: '@fixture/Beta' });
    await expect(first.getComponent({ componentName: 'Fixture/Beta0', appPath: a.appPath })).rejects.toThrow(
      'not found',
    );
    expect(renderers[0]!.renderer.renderComponent).toHaveBeenCalledTimes(1);
  });

  it('loads configured bundlers per checkout instead of the module default cache', async () => {
    const [a, b] = await Promise.all([workspace('Alpha', 'alpha'), workspace('Beta', 'beta')]);
    for (const [fixture, label] of [
      [a, 'Alpha'],
      [b, 'Beta'],
    ] as const) {
      await fs.appendFile(
        path.join(fixture.root, 'style-system.config.yaml'),
        '\nbundler:\n  customService: bundler.mjs\n',
      );
      await fs.writeFile(
        path.join(fixture.root, 'bundler.mjs'),
        `export default class {
        getBundlerId() { return '${label}'; } getFrameworkId() {} startDevServer() {} serveComponent() {}
        prerenderComponent() {} isServerRunning() {} getServerUrl() {} getServerPort() {} getCurrentAppPath() {} cleanup() {}
      }`,
      );
    }
    const host = createNodeStyleSystemHost();
    const [first, second] = await Promise.all([
      getBundlerServiceFromConfig({ workspaceRoot: a.root, host }),
      getBundlerServiceFromConfig({ workspaceRoot: b.root, host }),
    ]);
    expect(first.getBundlerId()).toBe('Alpha');
    expect(second.getBundlerId()).toBe('Beta');
    expect(first).not.toBe(second);
    expect((await new StyleSystemConfigLoader(a.root, undefined, host).loadRoot()).sharedComponentTags).toEqual([
      'alpha',
    ]);
  });

  it('keeps explicit-workspace bundlers independent when another renderer closes', async () => {
    const [a, b] = await Promise.all([workspace('Alpha', 'alpha'), workspace('Beta', 'beta')]);
    const imagePath = path.join(a.root, 'shot.png');
    await fs.writeFile(
      imagePath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHHsAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    vi.spyOn(GetUiComponentService.prototype, 'getComponent').mockResolvedValue({
      imagePath,
      format: 'png',
      dimensions: '1x1px',
      storyFilePath: '',
      storyFileContent: '',
      componentTitle: 'Fixture',
      storyPath: 'Fixture.stories.tsx',
      storyExport: 'Playground',
      renderHostPath: '.',
      resolvedColorScheme: 'light',
      availableStories: ['Playground'],
      renderedStory: 'Playground',
      colorScheme: 'light',
      viewport: { width: 1, height: 1 },
    });
    const start = vi
      .spyOn(ChildBundlerService.prototype, 'startDevServer')
      .mockResolvedValue({ url: 'http://localhost:1', port: 1 });
    const cleanup = vi.spyOn(ChildBundlerService.prototype, 'cleanup').mockResolvedValue();
    const first = createWarmStoryRenderer({ workspaceRoot: a.root, host: createNodeStyleSystemHost() });
    const second = createWarmStoryRenderer({ workspaceRoot: b.root, host: createNodeStyleSystemHost() });
    try {
      await Promise.all([
        first.call('get_component_visual', { appPath: a.appPath, componentName: 'Fixture/Alpha0' }),
        second.call('get_component_visual', { appPath: b.appPath, componentName: 'Fixture/Beta0' }),
      ]);
      const firstBundler = start.mock.contexts[start.mock.calls.findIndex(([appPath]) => appPath === a.appPath)];
      const secondBundler = start.mock.contexts[start.mock.calls.findIndex(([appPath]) => appPath === b.appPath)];
      expect(firstBundler).not.toBe(secondBundler);
      const fresh = await first.call('get_component_visual', {
        appPath: a.appPath,
        componentName: 'Fixture/Alpha0',
        renderContextFingerprint: 'new',
      });
      expect(fresh.metadata?.storyExport).toBe('Playground');
      expect(start.mock.contexts.at(-1)).not.toBe(firstBundler);
      await first.dispose();
      expect(cleanup.mock.contexts).toContain(firstBundler);
      expect(cleanup.mock.contexts).not.toContain(secondBundler);
      expect(
        (await second.call('get_component_visual', { appPath: b.appPath, componentName: 'Fixture/Beta0' })).images,
      ).toHaveLength(1);
    } finally {
      await Promise.all([first.dispose(), second.dispose()]);
    }
  });

  it.each([false, true])('recycles Vite before attempt 101, including failed attempts (%s)', async (fail) => {
    const a = await workspace('Alpha', 'alpha');
    const imagePath = path.join(a.root, 'shot.png');
    await fs.writeFile(imagePath, Buffer.from('png'));
    const getComponent = vi.spyOn(GetUiComponentService.prototype, 'getComponent');
    if (fail) getComponent.mockRejectedValue(new Error('Fixture unavailable'));
    else getComponent.mockResolvedValue({ imagePath } as Awaited<ReturnType<GetUiComponentService['getComponent']>>);
    let running = false;
    const start = vi.spyOn(ChildBundlerService.prototype, 'startDevServer').mockImplementation(async () => {
      running = true;
      return { url: 'http://localhost:1', port: 1 };
    });
    vi.spyOn(ChildBundlerService.prototype, 'isServerRunning').mockImplementation(() => running);
    vi.spyOn(ChildBundlerService.prototype, 'getCurrentAppPath').mockReturnValue(a.appPath);
    const cleanup = vi.spyOn(ChildBundlerService.prototype, 'cleanup').mockImplementation(async () => {
      running = false;
    });
    const renderer = createWarmStoryRenderer({ workspaceRoot: a.root, host: createNodeStyleSystemHost() });
    const capture = () =>
      renderer.call('get_component_visual', { appPath: a.appPath, componentName: 'Fixture/Alpha0' });
    try {
      for (let attempt = 0; attempt < 100; attempt++) expect((await capture()).isError).toBe(fail);
      expect(start).toHaveBeenCalledTimes(1);
      expect(cleanup).not.toHaveBeenCalled();
      expect((await capture()).isError).toBe(fail);
      expect(start).toHaveBeenCalledTimes(2);
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      await renderer.dispose();
    }
  });

  it('never replays a failed interaction after a capture starts', async () => {
    const a = await workspace('Alpha', 'alpha');
    vi.spyOn(ChildBundlerService.prototype, 'startDevServer').mockResolvedValue({ url: 'http://localhost:1', port: 1 });
    const execute = vi.spyOn(GetUiComponentService.prototype, 'getComponent').mockImplementation(async (input) => {
      input.captureHooks?.onStepsStarted?.();
      throw new Error('Failed to render component after a click');
    });
    const renderer = createWarmStoryRenderer({ workspaceRoot: a.root, host: createNodeStyleSystemHost() });
    try {
      const result = await renderer.call('get_component_visual', {
        appPath: a.appPath,
        componentName: 'Fixture/Alpha0',
        interactions: { steps: [{ action: 'click', selector: '#x' }] },
      });
      expect(result.isError).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await renderer.dispose();
    }
  });

  it('restarts a wedged dev server once and retries a failed render', async () => {
    const a = await workspace('Alpha', 'alpha');
    const imagePath = path.join(a.root, 'shot.png');
    await fs.writeFile(imagePath, Buffer.from('png'));
    const getComponent = vi
      .spyOn(GetUiComponentService.prototype, 'getComponent')
      .mockRejectedValueOnce(
        new Error('Failed to render component Fixture (Playground): page.goto: Timeout 30000ms exceeded.'),
      )
      .mockResolvedValue({ imagePath } as Awaited<ReturnType<GetUiComponentService['getComponent']>>);
    const start = vi
      .spyOn(ChildBundlerService.prototype, 'startDevServer')
      .mockResolvedValue({ url: 'http://localhost:1', port: 1 });
    const cleanup = vi.spyOn(ChildBundlerService.prototype, 'cleanup').mockResolvedValue();
    const renderer = createWarmStoryRenderer({ workspaceRoot: a.root, host: createNodeStyleSystemHost() });
    try {
      const result = await renderer.call('get_component_visual', {
        appPath: a.appPath,
        componentName: 'Fixture/Alpha0',
      });
      expect(result.isError).toBe(false);
      expect(result.images).toHaveLength(1);
      expect(getComponent).toHaveBeenCalledTimes(2);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(2);
      await renderer.restart();
      expect(cleanup).toHaveBeenCalledTimes(2);
    } finally {
      await renderer.dispose();
    }
  });

  it('stops an idle dev server after ten minutes and starts it again on the next call', async () => {
    const a = await workspace('Alpha', 'alpha');
    const imagePath = path.join(a.root, 'shot.png');
    await fs.writeFile(imagePath, Buffer.from('png'));
    vi.spyOn(GetUiComponentService.prototype, 'getComponent').mockResolvedValue({
      imagePath,
    } as Awaited<ReturnType<GetUiComponentService['getComponent']>>);
    let running = false;
    const start = vi.spyOn(ChildBundlerService.prototype, 'startDevServer').mockImplementation(async () => {
      running = true;
      return { url: 'http://localhost:1', port: 1 };
    });
    vi.spyOn(ChildBundlerService.prototype, 'isServerRunning').mockImplementation(() => running);
    vi.spyOn(ChildBundlerService.prototype, 'getCurrentAppPath').mockReturnValue(a.appPath);
    const cleanup = vi.spyOn(ChildBundlerService.prototype, 'cleanup').mockImplementation(async () => {
      running = false;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const renderer = createWarmStoryRenderer({ workspaceRoot: a.root, host: createNodeStyleSystemHost() });
    const capture = () =>
      renderer.call('get_component_visual', { appPath: a.appPath, componentName: 'Fixture/Alpha0' });
    const idleWindow = 10 * 60 * 1000;
    try {
      await capture();
      await vi.advanceTimersByTimeAsync(idleWindow - 1);
      await capture();
      expect(cleanup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(idleWindow);
      await capture();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      await renderer.dispose();
    }
  });

  it.each(['abort', 'dispose'] as const)('cancels an in-flight child startup on %s without retrying', async (kind) => {
    const a = await workspace('Alpha', 'alpha');
    let entered!: () => void;
    let cancelStartup!: (error: Error) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const startup = new Promise<{ url: string; port: number }>((_resolve, reject) => {
      cancelStartup = reject;
    });
    const start = vi.spyOn(ChildBundlerService.prototype, 'startDevServer').mockImplementation(() => {
      entered();
      return startup;
    });
    const cleanup = vi.spyOn(ChildBundlerService.prototype, 'cleanup').mockImplementation(async () => {
      cancelStartup(new Error('child startup cancelled'));
    });
    const render = vi.spyOn(GetUiComponentService.prototype, 'getComponent');
    const renderer = createWarmStoryRenderer({ workspaceRoot: a.root, host: createNodeStyleSystemHost() });
    const abort = new AbortController();
    const pending = renderer.call(
      'get_component_visual',
      { appPath: a.appPath, componentName: 'Fixture/Alpha0' },
      abort.signal,
    );
    const rejected = expect(pending).rejects.toThrow('cancelled');
    await started;
    if (kind === 'abort') abort.abort();
    else await renderer.dispose();
    await rejected;
    expect(cleanup).toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    expect(render).not.toHaveBeenCalled();
    await renderer.dispose();
  });
});
