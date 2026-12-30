import { promises as fs } from 'node:fs';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { StyleSystemConfigLoader } from '../../src/config/StyleSystemConfigLoader';
import type { StyleSystemHost } from '../../src/services/host';
const testHost: StyleSystemHost = { ...createNodeStyleSystemHost(), fs: fs as unknown as StyleSystemHost['fs'] };
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { GetCSSClassesTool } from '../../src/tools/GetCSSClassesTool';
import { ListThemesTool } from '../../src/tools/ListThemesTool';
import { resetStyleSystemConfigCache } from '../../src/config';
import type { CSSClassesServiceFactory } from '../../src/services/CssClasses';
import type { ThemeServiceFactory } from '../../src/services/ThemeService';

vi.mock(
  'node:fs',
  (): {
    promises: {
      realpath: (file: string) => Promise<string>;
      readdir: () => Promise<string[]>;
      readFile: ReturnType<typeof vi.fn>;
      access: ReturnType<typeof vi.fn>;
      stat: ReturnType<typeof vi.fn>;
    };
  } => ({
    promises: {
      realpath: async (file) => file,
      readdir: async () => [],
      readFile: vi.fn(),
      access: vi.fn(),
      stat: vi.fn(),
    },
  }),
);

vi.mock('../../src/utils/log', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/utils/TemplatesManagerService', () => ({
  TemplatesManagerService: {
    getWorkspaceRoot: vi.fn(async (): Promise<string> => '/mock/workspace'),
  },
}));

const ROOT_CONFIG_PATH = '/mock/workspace/style-system.config.yaml';

/** Serve a workspace root config plus a project config carrying the given themePath. */
function mockProjectConfig(themePath: string): void {
  vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as unknown as Awaited<ReturnType<typeof fs.stat>>);

  vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
    const pathText = typeof filePath === 'string' ? filePath : filePath instanceof URL ? filePath.pathname : '';

    if (pathText === ROOT_CONFIG_PATH) {
      return ['root: true', 'defaults:', '  type: tailwind'].join('\n');
    }

    if (pathText.endsWith('style-system.config.yaml')) {
      return ["themeProvider: '@agimonai/web-ui'", `themePath: ${themePath}`].join('\n');
    }

    const error = new Error('ENOENT') as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    throw error;
  });
}

describe('style-system theme path tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The config loader memoises per process; each test needs a clean read.
    resetStyleSystemConfigCache();
  });

  it('resolves get_css_classes app themePath from the workspace root', async () => {
    mockProjectConfig('packages/frontend/web-theme/dist/agiflow-theme.css');
    vi.mocked(fs.access).mockImplementation(async (candidate) => {
      if (candidate === '/mock/workspace/packages/frontend/web-theme/dist/agiflow-theme.css') return;
      throw new Error('ENOENT');
    });

    const extractClasses = vi.fn(async () => ({ category: 'colors', classes: {}, totalClasses: 0 }));
    const serviceFactory = {
      createService: vi.fn(async () => ({ extractClasses })),
    } as unknown as CSSClassesServiceFactory;
    const tool = new GetCSSClassesTool(
      serviceFactory,
      undefined,
      new StyleSystemConfigLoader(undefined, undefined, testHost),
    );

    const result = await tool.execute({ appPath: 'apps/agiflow-app', category: 'colors' });

    expect(result.isError).toBeFalsy();
    expect(extractClasses).toHaveBeenCalledWith(
      'colors',
      '/mock/workspace/packages/frontend/web-theme/dist/agiflow-theme.css',
    );
  });

  it('passes a resolved absolute themePath to list_themes', async () => {
    mockProjectConfig('packages/frontend/web-theme/dist/unsendbox-chatgpt-theme.css');
    vi.mocked(fs.access).mockImplementation(async (candidate) => {
      if (candidate === '/mock/workspace/packages/frontend/web-theme/dist/unsendbox-chatgpt-theme.css') return;
      throw new Error('ENOENT');
    });

    const listThemes = vi.fn(async () => ({ themes: [], source: 'css-file' as const }));
    const createService = vi.fn(async () => ({ listThemes }));
    const serviceFactory = { createService } as unknown as ThemeServiceFactory;
    const tool = new ListThemesTool(
      serviceFactory,
      new StyleSystemConfigLoader(undefined, undefined, testHost),
      testHost,
    );

    const result = await tool.execute({ appPath: 'apps/unsendbox-mcp-app' });

    expect(result.isError).toBeFalsy();
    expect(createService).toHaveBeenCalledWith({
      themePath: '/mock/workspace/packages/frontend/web-theme/dist/unsendbox-chatgpt-theme.css',
      cssFiles: undefined,
    });
  });
});
