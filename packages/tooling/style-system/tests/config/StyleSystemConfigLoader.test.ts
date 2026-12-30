/**
 * StyleSystemConfigLoader Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked file system
 * - Cover discovery, validation, precedence, and caching behaviour
 */

import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface MockFs {
  promises: {
    readFile: Mock;
    realpath: Mock;
    readdir: Mock;
    access: Mock;
    stat: Mock;
  };
}

vi.mock('node:fs', (): MockFs => ({
  promises: {
    readFile: vi.fn(),
    realpath: vi.fn(),
    readdir: vi.fn(),
    access: vi.fn(),
    stat: vi.fn(),
  },
}));

vi.mock('../../src/utils/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/utils/TemplatesManagerService', () => ({
  TemplatesManagerService: {
    getWorkspaceRoot: vi.fn(async (): Promise<string> => '/mock/workspace'),
  },
}));

import { promises as fs } from 'node:fs';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import type { StyleSystemHost } from '../../src/services/host';
import { StyleSystemConfigLoader } from '../../src/config/StyleSystemConfigLoader';
const testHost: StyleSystemHost = { ...createNodeStyleSystemHost(), fs: fs as unknown as StyleSystemHost['fs'] };
import { log } from '../../src/utils/log';
import { TemplatesManagerService } from '../../src/utils/TemplatesManagerService';

const ROOT_CONFIG = '/mock/workspace/style-system.config.yaml';

const ROOT_YAML = [
  'root: true',
  "sharedComponentTags: ['style-system', 'design-system']",
  'getCssClasses:',
  '  customService: packages/x/Css.ts',
  'bundler:',
  '  customService: packages/x/Bundler.ts',
  'defaults:',
  '  type: tailwind',
  '  colorScheme: automatic',
  'presets:',
  '  web-app:',
  '    viewport: { width: 1280, height: 800 }',
  "    componentLibrary: '@agimonai/frontend-web-ui'",
  '  mcp-app:',
  '    extends: web-app',
  '    rootComponent: src/components/Root/index.tsx',
  '  native-app:',
  '    bundler: vite-react-native',
  '    viewport: { width: 393, height: 852 }',
].join('\n');

function enoent(): NodeJS.ErrnoException {
  const error = new Error('ENOENT') as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

/** Serve a set of absolute paths; everything else raises ENOENT. */
function mockFiles(files: Record<string, string>, options: { dirExists?: boolean } = {}): void {
  vi.mocked(fs.realpath).mockImplementation(async (file) => String(file));
  vi.mocked(fs.readdir).mockImplementation(
    async (directory) =>
      Object.keys(files)
        .filter((file) => file.startsWith(String(directory) + '/'))
        .map((file) => file.slice(String(directory).length + 1)) as never,
  );
  vi.mocked(fs.stat).mockImplementation(async () => {
    if (options.dirExists === false) throw enoent();
    return { isDirectory: () => true } as unknown as Awaited<ReturnType<typeof fs.stat>>;
  });

  vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
    const key = typeof filePath === 'string' ? filePath : filePath instanceof URL ? filePath.pathname : '';
    if (key in files) return files[key];
    throw enoent();
  });
}

describe('StyleSystemConfigLoader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['pubroo-app', 'application', 'web-app', 'host'],
    ['boomlink-app', 'application', 'web-app', 'host'],
    ['web-blocknote', 'package', 'web-app', 'library'],
    ['native-ui', 'library', 'native-app', 'library'],
    ['expo', undefined, 'native-app', 'host'],
    ['bare', undefined, 'web-app', 'unresolved'],
    ['plugin', undefined, 'po-plugin', 'library'],
  ] as const)('infers the role of %s without a migration', async (name, projectType, preset, expected) => {
    const dir = '/mock/workspace/' + name;
    mockFiles({
      [ROOT_CONFIG]: ROOT_YAML + '\n  po-plugin: {}',
      [dir + '/style-system.config.yaml']: 'extends: ' + preset,
      [dir + '/project.json']: JSON.stringify({ projectType }),
      [dir + '/package.json']: JSON.stringify({ dependencies: { expo: '*' } }),
    });
    expect((await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject(name)).effectiveRole).toBe(
      expected,
    );
  });
  it.each(['nativeStoryHost: ../other', 'subsystem: {principleDocuments: [../other]}'])(
    'rejects an escaping review path: %s',
    async (config) => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML, '/mock/workspace/demo/style-system.config.yaml': config });
      await expect(new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject('demo')).rejects.toThrow(
        'escapes workspace',
      );
    },
  );
  it('rejects a document symlink outside the admitted workspace', async () => {
    mockFiles({
      [ROOT_CONFIG]: ROOT_YAML,
      '/mock/workspace/demo/style-system.config.yaml': 'subsystem: {principleDocuments: [docs/style.md]}',
    });
    vi.mocked(fs.realpath).mockImplementation(async (file) =>
      String(file).endsWith('style.md') ? '/outside/style.md' : String(file),
    );
    await expect(new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject('demo')).rejects.toThrow(
      'escapes workspace',
    );
  });
  it('lets explicit roles override metadata and replaces the whole subsystem', async () => {
    mockFiles({
      [ROOT_CONFIG]: ROOT_YAML + '\n  base: {subsystem: {id: base}}',
      '/mock/workspace/demo/style-system.config.yaml':
        'extends: base\nrole: library\nsubsystem: {label: Demo, review: {schemes: [dark]}}',
      '/mock/workspace/demo/project.json': '{"projectType":"application"}',
    });
    const project = await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject('demo');
    expect(project.effectiveRole).toBe('library');
    expect(project.config.subsystem).toEqual({ label: 'Demo', review: { schemes: ['dark'] } });
  });
  describe('loadRoot', () => {
    it('waits for asynchronous workspace discovery before reading config', async () => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML });
      let resolveWorkspace!: (root: string) => void;
      const discovery = new Promise<string>((resolve) => {
        resolveWorkspace = resolve;
      });
      vi.mocked(TemplatesManagerService.getWorkspaceRoot).mockReturnValueOnce(discovery);

      const pending = new StyleSystemConfigLoader(undefined, undefined, testHost).loadRoot();
      expect(fs.readFile).not.toHaveBeenCalled();
      resolveWorkspace('/mock/workspace');

      expect((await pending).sharedComponentTags).toEqual(['style-system', 'design-system']);
      expect(fs.readFile).toHaveBeenCalledWith(ROOT_CONFIG, 'utf-8');
    });

    it('parses the workspace root config', async () => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML });

      const root = await new StyleSystemConfigLoader(undefined, undefined, testHost).loadRoot();

      expect(root.sharedComponentTags).toEqual(['style-system', 'design-system']);
      expect(root.getCssClasses).toEqual({ customService: 'packages/x/Css.ts' });
      expect(root.bundler).toEqual({ customService: 'packages/x/Bundler.ts' });
    });

    it('falls back to built-in defaults and warns when no root config exists', async () => {
      mockFiles({});

      const root = await new StyleSystemConfigLoader(undefined, undefined, testHost).loadRoot();

      expect(root.defaults).toEqual({ type: 'tailwind' });
      expect(root.sharedComponentTags).toEqual(['style-system']);
      expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('No style-system.config.yaml'));
    });

    it('rejects a root config that does not assert root: true', async () => {
      mockFiles({ [ROOT_CONFIG]: 'defaults:\n  type: tailwind' });

      await expect(new StyleSystemConfigLoader(undefined, undefined, testHost).loadRoot()).rejects.toThrow('root:');
    });

    it('rejects unknown keys at the root', async () => {
      mockFiles({ [ROOT_CONFIG]: 'root: true\ntypo: 1' });

      await expect(new StyleSystemConfigLoader(undefined, undefined, testHost).loadRoot()).rejects.toThrow(
        'Invalid style-system config',
      );
    });
  });

  describe('resolveProject', () => {
    it('keeps each absolute project under its own checkout root in one loader', async () => {
      vi.mocked(TemplatesManagerService.getWorkspaceRoot).mockImplementation(async (startPath) =>
        startPath?.startsWith('/other/worktree/') ? '/other/worktree' : '/mock/workspace',
      );
      mockFiles({
        [ROOT_CONFIG]: 'root: true\ndefaults:\n  type: tailwind\n  colorScheme: dark',
        '/other/worktree/style-system.config.yaml': 'root: true\ndefaults:\n  type: tailwind\n  colorScheme: light',
      });
      const loader = new StyleSystemConfigLoader(undefined, undefined, testHost);
      expect((await loader.resolveProject('/mock/workspace/apps/one')).config.colorScheme).toBe('dark');
      expect((await loader.resolveProject('/other/worktree/apps/two')).config.colorScheme).toBe('light');
      expect((await loader.resolveProject('/mock/workspace/apps/one')).config.colorScheme).toBe('dark');
      expect(vi.mocked(fs.readFile).mock.calls.filter(([file]) => file === ROOT_CONFIG)).toHaveLength(1);
    });

    it('requires a non-empty appPath', async () => {
      await expect(new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject('')).rejects.toThrow(
        'appPath is required and must be a non-empty string',
      );
    });

    it('throws when the project directory does not exist', async () => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML }, { dirExists: false });

      await expect(
        new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject('apps/nope'),
      ).rejects.toThrow('Project directory not found');
    });

    it('reports hasProjectConfig false and falls back to defaults when the project has no config', async () => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML });

      const resolved = await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject(
        'apps/bare-app',
      );

      expect(resolved.hasProjectConfig).toBe(false);
      expect(resolved.appliedPresets).toEqual([]);
      expect(resolved.config).toEqual({ type: 'tailwind', colorScheme: 'automatic' });
    });

    it('merges defaults, the preset chain, and project overrides', async () => {
      mockFiles({
        [ROOT_CONFIG]: ROOT_YAML,
        '/mock/workspace/apps/demo-mcp-app/style-system.config.yaml': [
          'extends: mcp-app',
          'themePath: packages/frontend/web-theme/dist/demo-theme.css',
        ].join('\n'),
      });

      const resolved = await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject(
        'apps/demo-mcp-app',
      );

      expect(resolved.hasProjectConfig).toBe(true);
      expect(resolved.projectConfigPath).toBe('/mock/workspace/apps/demo-mcp-app/style-system.config.yaml');
      expect(resolved.appliedPresets).toEqual(['web-app', 'mcp-app']);
      expect(resolved.config).toEqual({
        type: 'tailwind',
        colorScheme: 'automatic',
        viewport: { width: 1280, height: 800 },
        componentLibrary: '@agimonai/frontend-web-ui',
        rootComponent: 'src/components/Root/index.tsx',
        themePath: 'packages/frontend/web-theme/dist/demo-theme.css',
      });
    });

    it('lets a project override an inherited preset value', async () => {
      mockFiles({
        [ROOT_CONFIG]: ROOT_YAML,
        '/mock/workspace/apps/demo-app/style-system.config.yaml': 'extends: web-app\ncolorScheme: dark',
      });

      const resolved = await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject(
        'apps/demo-app',
      );

      expect(resolved.config.colorScheme).toBe('dark');
      // The rest of the preset still applies.
      expect(resolved.config.componentLibrary).toBe('@agimonai/frontend-web-ui');
    });

    it('rejects a project config carrying root-only keys', async () => {
      mockFiles({
        [ROOT_CONFIG]: ROOT_YAML,
        '/mock/workspace/apps/demo-app/style-system.config.yaml': 'presets:\n  x: {}',
      });

      await expect(
        new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject('apps/demo-app'),
      ).rejects.toThrow('Invalid style-system config');
    });

    it('rejects a viewport beyond the supported maximum', async () => {
      mockFiles({
        [ROOT_CONFIG]: ROOT_YAML,
        '/mock/workspace/apps/demo-app/style-system.config.yaml': 'viewport: { width: 99999, height: 800 }',
      });

      await expect(
        new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject('apps/demo-app'),
      ).rejects.toThrow('Invalid style-system config');
    });
  });

  describe('Expo colorScheme fallback', () => {
    it('applies app.json userInterfaceStyle for a native project with no configured colorScheme', async () => {
      mockFiles({
        [ROOT_CONFIG]:
          'root: true\ndefaults:\n  type: tailwind\npresets:\n  native-app:\n    bundler: vite-react-native',
        '/mock/workspace/apps/demo-native-app/style-system.config.yaml': 'extends: native-app',
        '/mock/workspace/apps/demo-native-app/app.json': JSON.stringify({ expo: { userInterfaceStyle: 'light' } }),
      });

      const resolved = await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject(
        'apps/demo-native-app',
      );

      expect(resolved.config.colorScheme).toBe('light');
    });

    it('never overrides a configured colorScheme, even when app.json disagrees', async () => {
      // Mirrors apps/pubroo-native-app: config says automatic, app.json says light.
      mockFiles({
        [ROOT_CONFIG]: ROOT_YAML,
        '/mock/workspace/apps/demo-native-app/style-system.config.yaml': 'extends: native-app',
        '/mock/workspace/apps/demo-native-app/app.json': JSON.stringify({ expo: { userInterfaceStyle: 'light' } }),
      });

      const resolved = await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject(
        'apps/demo-native-app',
      );

      expect(resolved.config.colorScheme).toBe('automatic');
    });

    it('does not read app.json for a non-native project', async () => {
      mockFiles({
        [ROOT_CONFIG]: 'root: true\ndefaults:\n  type: tailwind',
        '/mock/workspace/apps/demo-app/style-system.config.yaml': 'themePath: a.css',
        '/mock/workspace/apps/demo-app/app.json': JSON.stringify({ expo: { userInterfaceStyle: 'dark' } }),
      });

      const resolved = await new StyleSystemConfigLoader(undefined, undefined, testHost).resolveProject(
        'apps/demo-app',
      );

      expect(resolved.config.colorScheme).toBeUndefined();
      const readPaths = vi.mocked(fs.readFile).mock.calls.map((call) => call[0]);
      expect(readPaths).not.toContain('/mock/workspace/apps/demo-app/app.json');
    });
  });

  describe('caching', () => {
    it('reads the root config once across many project resolves', async () => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML });
      const loader = new StyleSystemConfigLoader(undefined, undefined, testHost);

      await loader.resolveProject('apps/a');
      await loader.resolveProject('apps/b');

      const rootReads = vi.mocked(fs.readFile).mock.calls.filter((call) => call[0] === ROOT_CONFIG);
      expect(rootReads).toHaveLength(1);
    });

    it('de-duplicates concurrent resolves of the same project', async () => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML });
      const loader = new StyleSystemConfigLoader(undefined, undefined, testHost);

      const [first, second] = await Promise.all([loader.resolveProject('apps/a'), loader.resolveProject('apps/a')]);

      expect(first).toBe(second);
    });

    it('re-reads after invalidate', async () => {
      mockFiles({ [ROOT_CONFIG]: ROOT_YAML });
      const loader = new StyleSystemConfigLoader(undefined, undefined, testHost);

      await loader.loadRoot();
      loader.invalidate();
      await loader.loadRoot();

      const rootReads = vi.mocked(fs.readFile).mock.calls.filter((call) => call[0] === ROOT_CONFIG);
      expect(rootReads).toHaveLength(2);
    });

    it('does not cache a failed resolve, so a fixed config is picked up', async () => {
      mockFiles({
        [ROOT_CONFIG]: ROOT_YAML,
        '/mock/workspace/apps/demo-app/style-system.config.yaml': 'viewport: { width: 0, height: 0 }',
      });
      const loader = new StyleSystemConfigLoader(undefined, undefined, testHost);

      await expect(loader.resolveProject('apps/demo-app')).rejects.toThrow('Invalid style-system config');

      mockFiles({
        [ROOT_CONFIG]: ROOT_YAML,
        '/mock/workspace/apps/demo-app/style-system.config.yaml': 'extends: web-app',
      });
      await expect(loader.resolveProject('apps/demo-app')).resolves.toMatchObject({ hasProjectConfig: true });
    });
  });
});
