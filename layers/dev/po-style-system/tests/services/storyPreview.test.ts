import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

import {
  getBundlerService,
  type BaseBundlerService,
  type DesignSystemConfig,
} from '@agimon-ai/po-style-system-tooling';
import { Effect } from 'effect';

import { StoryPreviewService as MountedPreview, type StoryPreviewRenderer } from '../../src/services/storyPreview';
import type { StoryPreviewFiles } from '../../src/services/storyPreview/type';
import { StyleSystemCatalogService } from '../../src/services/styleSystemCatalog';
import { createNodeStoryPreviewService, nodeStoryPreviewFiles, nodeStyleSystemHost } from '../helpers/nodeHost';

vi.mock('@agimon-ai/po-style-system-tooling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-style-system-tooling')>()),
  getBundlerService: vi.fn(),
}));
const config = {} as DesignSystemConfig;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data = Buffer.alloc(0)): Buffer {
  const name = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  name.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([name, data])), chunk.length - 4);
  return chunk;
}

function png(width = 320, height = 180, size?: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * (1 + width * 4));
  const image = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND'),
  ]);
  return size === undefined || size <= image.length ? image : Buffer.concat([image, Buffer.alloc(size - image.length)]);
}

describe('StoryPreviewService', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-style-preview-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('builds self-contained HTML for an exact story export and owns its artifact', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const artifact = path.join(app, '.tmp', 'dist-test');
    fs.mkdirSync(artifact, { recursive: true });
    const storySource = "export default { title: 'Button' }; export const Primary = {};";
    fs.writeFileSync(story, storySource);
    const htmlPath = path.join(artifact, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html><button>Preview</button>');
    const prerenderComponent = vi.fn().mockResolvedValue({ htmlFilePath: htmlPath });
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createBundler: async () => ({ prerenderComponent }) as unknown as BaseBundlerService,
      createHandle: () => 'preview-handle',
    });

    const result = await service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' });

    expect(result).toEqual(
      expect.objectContaining({
        handle: 'preview-handle',
        storyPath: 'app/Button.stories.tsx',
        storyExport: 'Primary',
        sourceSha256: createHash('sha256').update(storySource).digest('hex'),
      }),
    );
    expect(result.html).toContain('<button>Preview</button>');
    expect(prerenderComponent).toHaveBeenCalledWith(
      expect.objectContaining({
        appPath: fs.realpathSync(app),
        componentPath: fs.realpathSync(story),
        storyName: 'Primary',
      }),
    );
    await expect(service.dispose('preview-handle')).resolves.toBe(true);
    expect(fs.existsSync(artifact)).toBe(false);
    await expect(service.dispose('preview-handle')).resolves.toBe(false);
  });

  it('keeps identical builds independently owned', async () => {
    const storyPath = 'Button.stories.tsx';
    fs.writeFileSync(path.join(root, storyPath), "export default { title: 'Button' }; export const Primary = {};");
    const prerenderComponent = vi.fn(async () => {
      const directory = fs.mkdtempSync(path.join(root, '.tmp', 'dist-'));
      const htmlFilePath = path.join(directory, 'index.html');
      fs.writeFileSync(htmlFilePath, '<!doctype html>');
      return { htmlFilePath };
    });
    fs.mkdirSync(path.join(root, '.tmp'));
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createBundler: () => ({ prerenderComponent }) as unknown as BaseBundlerService,
    });
    const input = { appPath: '.', storyPath, storyExport: 'Primary' };
    const [first, second] = await Promise.all([service.build(input), service.build(input)]);
    expect(first.handle).not.toBe(second.handle);
    expect(prerenderComponent).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(path.join(root, '.tmp'))).toHaveLength(2);
    await expect(service.dispose(first.handle)).resolves.toBe(true);
    expect(fs.readdirSync(path.join(root, '.tmp'))).toHaveLength(1);
    await expect(service.dispose(second.handle)).resolves.toBe(true);
    expect(fs.readdirSync(path.join(root, '.tmp'))).toHaveLength(0);
  });

  it('renders under a shipped theme through a temporary stylesheet it removes afterwards', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const artifact = path.join(app, '.tmp', 'dist-test');
    fs.mkdirSync(artifact, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");
    const htmlPath = path.join(artifact, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html>');
    let themeCss = '';
    let themeFile = '';
    const prerenderComponent = vi.fn(async (options: { cssFiles: string[] }) => {
      themeFile = options.cssFiles.at(-1)!;
      themeCss = fs.readFileSync(themeFile, 'utf8');
      return { htmlFilePath: htmlPath };
    });
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => ({ cssFiles: ['styles/preview.css'] }) as DesignSystemConfig,
      createBundler: () => ({ prerenderComponent }) as unknown as BaseBundlerService,
      createHandle: () => 'themed',
    });
    const request = { appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' };

    await service.build({ ...request, theme: 'po-nord-dark' });

    expect(prerenderComponent).toHaveBeenCalledWith(
      expect.objectContaining({ darkMode: true, cssFiles: ['styles/preview.css', themeFile] }),
    );
    expect(themeCss).toContain(':root:root, [data-theme], [style*="--po-bg"] {');
    expect(themeCss).toContain('color-scheme: dark !important;');
    expect(themeCss).toContain('--po-bg: #2e3440 !important;');
    const declarations = themeCss.split('\n').filter((line) => line.trim().endsWith(';'));
    expect(declarations.length).toBeGreaterThan(1);
    expect(declarations.every((line) => line.trim().endsWith(' !important;'))).toBe(true);
    expect(fs.existsSync(themeFile)).toBe(false);
    await expect(service.build({ ...request, theme: 'po-one-dark' })).rejects.toThrow('Unknown theme "po-one-dark".');
  });

  it('leaves the stylesheet default untouched when no theme is requested', async () => {
    const app = path.join(root, 'app');
    const artifact = path.join(app, '.tmp', 'dist-test');
    fs.mkdirSync(artifact, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const htmlPath = path.join(artifact, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html>');
    const prerenderComponent = vi.fn().mockResolvedValue({ htmlFilePath: htmlPath });
    let loaded = { cssFiles: ['styles/preview.css'] } as DesignSystemConfig;
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => loaded,
      createBundler: () => ({ prerenderComponent }) as unknown as BaseBundlerService,
    });
    const request = { appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' };

    await service.build(request);

    expect(prerenderComponent).toHaveBeenCalledWith(
      expect.objectContaining({ darkMode: false, cssFiles: ['styles/preview.css'] }),
    );
    expect(fs.readdirSync(path.join(app, '.tmp')).filter((name) => name.startsWith('po-theme-'))).toEqual([]);

    // The person's scheme picks dark mode, unless the project pins its colorScheme.
    await service.build({ ...request, defaultColorScheme: 'dark' });
    expect(prerenderComponent).toHaveBeenLastCalledWith(
      expect.objectContaining({ darkMode: true, cssFiles: ['styles/preview.css'] }),
    );
    loaded = { ...loaded, colorScheme: 'light' } as DesignSystemConfig;
    await service.build({ ...request, defaultColorScheme: 'dark' });
    expect(prerenderComponent).toHaveBeenLastCalledWith(expect.objectContaining({ darkMode: false }));
  });

  it('refuses to build for an already aborted request without touching the bundler', async () => {
    fs.mkdirSync(path.join(root, 'app'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'app', 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const prerenderComponent = vi.fn();
    const loadConfig = vi.fn(async () => config);
    const service = createNodeStoryPreviewService(root, {
      loadConfig,
      createBundler: () => ({ prerenderComponent }) as unknown as BaseBundlerService,
    });
    const aborted = new AbortController();
    aborted.abort();

    await expect(
      service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' }, aborted.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(loadConfig).not.toHaveBeenCalled();
    expect(prerenderComponent).not.toHaveBeenCalled();
  });

  it('removes a build artifact produced after its request was aborted', async () => {
    const app = path.join(root, 'app');
    const artifact = path.join(app, '.tmp', 'dist-test');
    fs.mkdirSync(artifact, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const htmlPath = path.join(artifact, 'index.html');
    const controller = new AbortController();
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createBundler: () =>
        ({
          prerenderComponent: vi.fn(async () => {
            fs.writeFileSync(htmlPath, '<!doctype html>');
            controller.abort();
            return { htmlFilePath: htmlPath };
          }),
        }) as unknown as BaseBundlerService,
      createHandle: () => 'stale',
    });

    await expect(
      service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.existsSync(artifact)).toBe(false);
    await expect(service.dispose('stale')).resolves.toBe(false);
  });

  it('builds with the bundler the project config names, so native stories get react-native-web', async () => {
    const app = path.join(root, 'app');
    const artifact = path.join(app, '.tmp', 'dist-test');
    fs.mkdirSync(artifact, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const htmlPath = path.join(artifact, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html>');
    const prerenderComponent = vi.fn().mockResolvedValue({ htmlFilePath: htmlPath });
    vi.mocked(getBundlerService).mockReturnValue({ prerenderComponent } as unknown as BaseBundlerService);
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => ({ bundler: 'vite-react-native' }) as DesignSystemConfig,
    });

    await service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' });

    expect(getBundlerService).toHaveBeenCalledWith('vite-react-native');
    expect(prerenderComponent).toHaveBeenCalledOnce();
  });
  it('cleans the artifact when handle registration fails', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const artifact = path.join(app, '.tmp', 'dist-test');
    fs.mkdirSync(artifact, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");
    const htmlPath = path.join(artifact, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html><button>Preview</button>');
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createBundler: () =>
        ({
          prerenderComponent: vi.fn().mockResolvedValue({ htmlFilePath: htmlPath }),
        }) as unknown as BaseBundlerService,
      createHandle: () => {
        throw new Error('handle unavailable');
      },
    });

    await expect(
      service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' }),
    ).rejects.toThrow('handle unavailable');
    expect(fs.existsSync(artifact)).toBe(false);
  });

  it('exports a bounded PNG from the renderer temporary root and cleans up its exact artifact', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const imageRoot = path.join(root, 'renderer-images');
    const imagePath = path.join(imageRoot, 'button.png');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(imageRoot, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");
    fs.writeFileSync(imagePath, png());
    const dispose = vi.fn().mockResolvedValue(undefined);
    const renderComponent = vi.fn().mockResolvedValue({ imagePath, width: 999, height: 999 });
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createRenderer: () => ({ renderComponent, dispose }) as unknown as StoryPreviewRenderer,
      rendererTemporaryRoot: () => imageRoot,
      createHandle: () => 'capture-1',
    });

    await expect(
      service.exportImage({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' }),
    ).resolves.toMatchObject({
      data: png().toString('base64'),
      mimeType: 'image/png',
      captureId: 'capture-1',
      width: 320,
      height: 180,
      storyPath: 'app/Button.stories.tsx',
      storyExport: 'Primary',
    });
    expect(fs.existsSync(imagePath)).toBe(false);
    expect(fs.existsSync(imageRoot)).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('renders the image at the project viewport so native stories get a phone frame', async () => {
    const app = path.join(root, 'app');
    const imageRoot = path.join(root, 'renderer-images');
    const imagePath = path.join(imageRoot, 'phone.png');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(imageRoot, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    fs.writeFileSync(imagePath, png());
    const renderComponent = vi.fn().mockResolvedValue({ imagePath });
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () =>
        ({ bundler: 'vite-react-native', viewport: { width: 393, height: 852 } }) as DesignSystemConfig,
      createRenderer: () =>
        ({ renderComponent, dispose: vi.fn().mockResolvedValue(undefined) }) as unknown as StoryPreviewRenderer,
      rendererTemporaryRoot: () => imageRoot,
    });

    await service.exportImage({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' });

    expect(renderComponent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ storyName: 'Primary', width: 393, height: 852 }),
    );
  });

  it('refuses to export an image for an already aborted request', async () => {
    fs.mkdirSync(path.join(root, 'app'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'app', 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const createRenderer = vi.fn();
    const service = createNodeStoryPreviewService(root, { loadConfig: async () => config, createRenderer });
    const aborted = new AbortController();
    aborted.abort();

    await expect(
      service.exportImage(
        { appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' },
        aborted.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(createRenderer).not.toHaveBeenCalled();
  });

  it('removes even a retained screenshot that finished after its request was aborted', async () => {
    const app = path.join(root, 'app');
    const temporaryDirectory = path.join(root, 'session-temp');
    const imageRoot = path.join(temporaryDirectory, 'previews');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(imageRoot, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const imagePath = path.join(imageRoot, 'late.png');
    const controller = new AbortController();
    const dispose = vi.fn().mockResolvedValue(undefined);
    const service = createNodeStoryPreviewService(
      root,
      {
        loadConfig: async () => config,
        createRenderer: () =>
          ({
            renderComponent: vi.fn(async () => {
              fs.writeFileSync(imagePath, png());
              controller.abort();
              return { imagePath };
            }),
            dispose,
          }) as unknown as StoryPreviewRenderer,
      },
      temporaryDirectory,
    );

    await expect(
      service.exportImage(
        { appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.existsSync(imagePath)).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(['request abort', 'service close', 'mounted request abort', 'mounted service close'] as const)(
    'removes a retained PNG on %s during the final read',
    async (stop) => {
      const temporaryDirectory = path.join(root, 'session-temp');
      const imagePath = path.join(temporaryDirectory, 'previews', 'capture.png');
      fs.mkdirSync(path.dirname(imagePath), { recursive: true });
      fs.writeFileSync(imagePath, png());
      fs.writeFileSync(
        path.join(root, 'Button.stories.tsx'),
        "export default { title: 'Button' }; export const Primary = {};",
      );
      let entered!: () => void;
      let unblock!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const release = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const files: StoryPreviewFiles = {
        ...nodeStoryPreviewFiles,
        readFile: (async (file: string, encoding?: 'utf8') => {
          if (encoding) return nodeStoryPreviewFiles.readFile(file, encoding);
          const bytes = await nodeStoryPreviewFiles.readFile(file);
          entered();
          await release;
          return bytes;
        }) as StoryPreviewFiles['readFile'],
      };
      const dispose = vi.fn().mockResolvedValue(undefined);
      const dependencies = {
        files,
        loadConfig: async () => config,
        createRenderer: () => ({ renderComponent: vi.fn().mockResolvedValue({ imagePath }), dispose }),
      };
      const service = stop.startsWith('mounted')
        ? new MountedPreview(
            root,
            {
              ...dependencies,
              host: nodeStyleSystemHost,
              createHandle: () => 'capture',
              rendererTemporaryRoot: () => temporaryDirectory,
              createBundler: () => {
                throw new Error('Unexpected build');
              },
            },
            new StyleSystemCatalogService(root, fs.promises, undefined, { host: nodeStyleSystemHost }),
            temporaryDirectory,
            {
              runExit: (program, options) => Effect.runPromiseExit(program, { signal: options?.signal }),
            },
          )
        : createNodeStoryPreviewService(root, dependencies, temporaryDirectory);
      const controller = new AbortController();
      const input = { appPath: '.', storyPath: 'Button.stories.tsx', storyExport: 'Primary' };
      const pending = service.exportImage(input, controller.signal);
      let closing: Promise<void> | undefined;
      try {
        await Promise.race([
          reading,
          pending.then(() => {
            throw new Error('Image export skipped the read barrier');
          }),
        ]);
        if (stop.endsWith('service close')) {
          closing = service.close();
          await expect(service.exportImage(input)).rejects.toMatchObject({ name: 'AbortError' });
        } else {
          controller.abort();
        }
        await Promise.resolve();
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        unblock();
        await closing;
      }
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(fs.existsSync(imagePath)).toBe(false);
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it('rejects and does not delete a renderer path outside the canonical temporary root', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const imageRoot = path.join(root, 'renderer-images');
    const outsideImage = path.join(root, 'outside.png');
    const linkedImage = path.join(imageRoot, 'linked.png');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(imageRoot, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");
    fs.writeFileSync(outsideImage, png());
    fs.symlinkSync(outsideImage, linkedImage);
    const dispose = vi.fn().mockResolvedValue(undefined);
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createRenderer: () =>
        ({
          renderComponent: vi.fn().mockResolvedValue({ imagePath: linkedImage }),
          dispose,
        }) as unknown as StoryPreviewRenderer,
      rendererTemporaryRoot: () => imageRoot,
    });

    await expect(
      service.exportImage({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' }),
    ).rejects.toThrow('outside its temporary directory');
    expect(fs.existsSync(outsideImage)).toBe(true);
    expect(fs.existsSync(linkedImage)).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('passes the session preview root to the renderer and retains exported screenshots', async () => {
    const app = path.join(root, 'app');
    const temporaryDirectory = path.join(root, 'session-temp');
    const imageRoot = path.join(temporaryDirectory, 'previews');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(imageRoot, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const imagePath = path.join(imageRoot, 'capture.png');
    fs.writeFileSync(imagePath, png());
    const dispose = vi.fn().mockResolvedValue(undefined);
    const createRenderer = vi.fn(
      () => ({ renderComponent: vi.fn().mockResolvedValue({ imagePath }), dispose }) as unknown as StoryPreviewRenderer,
    );
    const service = createNodeStoryPreviewService(
      root,
      { loadConfig: async () => config, createRenderer },
      temporaryDirectory,
    );
    await service.exportImage({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' });
    expect(createRenderer).toHaveBeenCalledWith(expect.anything(), fs.realpathSync(app), imageRoot);
    expect(fs.existsSync(imagePath)).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('rejects a non-regular artifact without recursively deleting it', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const imageRoot = path.join(root, 'renderer-images');
    const imageDirectory = path.join(imageRoot, 'not-a-file.png');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(imageDirectory, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");
    const dispose = vi.fn().mockResolvedValue(undefined);
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createRenderer: () =>
        ({
          renderComponent: vi.fn().mockResolvedValue({ imagePath: imageDirectory }),
          dispose,
        }) as unknown as StoryPreviewRenderer,
      rendererTemporaryRoot: () => imageRoot,
    });

    await expect(
      service.exportImage({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' }),
    ).rejects.toThrow('non-regular PNG');
    expect(fs.existsSync(imageDirectory)).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('rejects oversized and malformed PNG artifacts, removes regular owned files, and disposes the renderer', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const imageRoot = path.join(root, 'renderer-images');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(imageRoot, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");

    const valid = png();
    const badCrc = Buffer.from(valid);
    badCrc[29] ^= 1;
    const signature = valid.subarray(0, 8);
    for (const [name, image, error] of [
      ['large.png', png(320, 180, 2 * 1024 * 1024 + 1), 'oversized PNG'],
      ['bad.png', Buffer.from('not png'), 'invalid PNG'],
      ['truncated.png', valid.subarray(0, valid.length - 1), 'invalid PNG'],
      ['missing-end.png', valid.subarray(0, valid.length - 12), 'invalid PNG'],
      ['bad-crc.png', badCrc, 'invalid PNG'],
      ['wrong-first-chunk.png', Buffer.concat([signature, pngChunk('IDAT'), pngChunk('IEND')]), 'invalid PNG'],
      ['wide.png', png(1601, 180), 'dimensions outside'],
    ] as const) {
      const imagePath = path.join(imageRoot, name);
      fs.writeFileSync(imagePath, image);
      const dispose = vi.fn().mockResolvedValue(undefined);
      const service = createNodeStoryPreviewService(root, {
        loadConfig: async () => config,
        createRenderer: () =>
          ({
            renderComponent: vi.fn().mockResolvedValue({ imagePath }),
            dispose,
          }) as unknown as StoryPreviewRenderer,
        rendererTemporaryRoot: () => imageRoot,
      });
      await expect(
        service.exportImage({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' }),
      ).rejects.toThrow(error);
      expect(fs.existsSync(imagePath)).toBe(false);
      expect(dispose).toHaveBeenCalledOnce();
    }
  });

  it('rejects a valid identifier that is not an exported story', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");
    const createBundler = vi.fn();
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createBundler,
      createHandle: () => 'unused',
    });

    await expect(
      service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Secondary' }),
    ).rejects.toThrow('was not found');
    expect(createBundler).not.toHaveBeenCalled();
  });

  it('rejects paths that escape the workspace through a symlink', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'po-style-outside-'));
    const linked = path.join(root, 'linked');
    fs.symlinkSync(outside, linked, 'dir');
    const service = createNodeStoryPreviewService(root, {
      loadConfig: async () => config,
      createBundler: () => ({}) as unknown as BaseBundlerService,
      createHandle: () => 'unused',
    });

    await expect(
      service.build({ appPath: linked, storyPath: path.join(linked, 'Escape.stories.tsx'), storyExport: 'Primary' }),
    ).rejects.toThrow('appPath must remain inside the workspace root');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('returns exact metadata concurrently for duplicated story titles', async () => {
    const app = path.join(root, 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'First.stories.js'),
      "export default { title: 'Shared' }; export const Primary = { name: 'First' };",
    );
    fs.writeFileSync(
      path.join(app, 'Second.stories.tsx'),
      "export default { title: 'Shared' }; export const Alternate = {};",
    );
    const service = createNodeStoryPreviewService(root);
    const [first, second] = await Promise.all([
      service.metadata({ storyPath: 'app/First.stories.js' }),
      service.metadata({ storyPath: 'app/Second.stories.tsx' }),
    ]);

    expect(first).toMatchObject({
      storyPath: 'app/First.stories.js',
      appPath: '.',
      exports: [{ exportName: 'Primary', label: 'First' }],
    });
    expect(second).toMatchObject({
      storyPath: 'app/Second.stories.tsx',
      exports: [{ exportName: 'Alternate' }],
    });
  });

  it('resolves a native story to the react-native-web app, not the web package that holds it', async () => {
    // The config loader stops its root search at a repository boundary.
    fs.mkdirSync(path.join(root, '.git'));
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    };
    write(
      'style-system.config.yaml',
      'root: true\ndefaults:\n  type: tailwind\npresets:\n  plugin:\n    colorScheme: dark\n  native-app:\n    bundler: vite-react-native\n',
    );
    write('apps/native/style-system.config.yaml', 'extends: native-app\n');
    // A second native project with a longer path, which the catalog's nearest-first order would favour.
    write('packages/native-components/style-system.config.yaml', 'extends: native-app\n');
    write('packages/plugin/style-system.config.yaml', 'extends: plugin\n');
    write(
      'packages/plugin/Sheet.native.stories.tsx',
      "export default { title: 'Sheet' }; export const Playground = {};",
    );
    write('packages/plugin/Card.stories.tsx', "export default { title: 'Card' }; export const Playground = {};");
    const service = createNodeStoryPreviewService(root);

    await expect(service.metadata({ storyPath: 'packages/plugin/Sheet.native.stories.tsx' })).resolves.toMatchObject({
      appPath: 'apps/native',
    });
    await expect(service.metadata({ storyPath: 'packages/plugin/Card.stories.tsx' })).resolves.toMatchObject({
      appPath: 'packages/plugin',
    });
    const catalog = await new StyleSystemCatalogService(root, fs.promises, undefined, {
      host: nodeStyleSystemHost,
    }).read();
    expect(catalog.components.find((entry) => entry.title === 'Sheet')?.projectPath).toBe('apps/native');
    expect(catalog.components.find((entry) => entry.title === 'Card')?.projectPath).toBe('packages/plugin');
  });

  it('rejects invalid story exports before executing workspace code', async () => {
    const service = createNodeStoryPreviewService(root);
    await expect(
      service.build({ appPath: '.', storyPath: 'Story.stories.tsx', storyExport: 'Primary;alert(1)' }),
    ).rejects.toThrow('storyExport must be an exact JavaScript named export');
  });

  it('retains failed artifact removals for retry and retries on subsequent close', async () => {
    const app = path.join(root, 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    const artifactDir = path.join(app, '.tmp', 'style-system', 'out-retry');
    fs.mkdirSync(artifactDir, { recursive: true });
    const htmlPath = path.join(artifactDir, 'index.html');
    fs.writeFileSync(htmlPath, '<div>ok</div>');

    let failOnce = true;
    const rm = vi.fn(async (target: string, options?: { force?: boolean; recursive?: boolean }) => {
      if (target.endsWith('out-retry') && failOnce) {
        failOnce = false;
        throw new Error('EBUSY');
      }
      await fs.promises.rm(target, options);
    });
    const service = createNodeStoryPreviewService(root, {
      files: { ...fs.promises, rm },
      loadConfig: async () => config,
      createBundler: () => ({ prerenderComponent: vi.fn().mockResolvedValue({ htmlFilePath: htmlPath }) }),
    });
    const built = await service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' });
    await expect(service.close()).rejects.toThrow('EBUSY');
    expect(fs.existsSync(artifactDir)).toBe(true);
    await expect(service.close()).resolves.toBeUndefined();
    expect(fs.existsSync(artifactDir)).toBe(false);
    await expect(service.dispose(built.handle)).resolves.toBe(false);
  });

  it('bounds concurrent removals in disposeAll', async () => {
    const app = path.join(root, 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(
      path.join(app, 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};\n",
    );
    let seq = 0;
    let active = 0;
    let peak = 0;
    const rm = vi.fn(async (target: string, options?: { force?: boolean; recursive?: boolean }) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      await fs.promises.rm(target, options);
    });
    const service = createNodeStoryPreviewService(root, {
      files: { ...fs.promises, rm },
      loadConfig: async () => config,
      createBundler: () => ({
        prerenderComponent: vi.fn(async () => {
          const dir = path.join(app, '.tmp', 'style-system', `out-${++seq}`);
          fs.mkdirSync(dir, { recursive: true });
          const htmlFilePath = path.join(dir, 'index.html');
          fs.writeFileSync(htmlFilePath, '<div>ok</div>');
          return { htmlFilePath };
        }),
      }),
    });
    for (let i = 0; i < 8; i++) {
      await service.build({ appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' });
    }
    await service.disposeAll();
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('forwards priority and signal and removes temporary PNG when retainImage is false', async () => {
    const app = path.join(root, 'app');
    const story = path.join(app, 'Button.stories.tsx');
    const sessionTemp = path.join(root, 'session-temp');
    const previewsDir = path.join(sessionTemp, 'previews');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(previewsDir, { recursive: true });
    fs.writeFileSync(story, "export default { title: 'Button' }; export const Primary = {};\n");
    const imagePath = path.join(previewsDir, 'thumb.png');
    fs.writeFileSync(imagePath, png());
    const renderComponent = vi.fn().mockResolvedValue({ imagePath });
    const service = createNodeStoryPreviewService(
      root,
      {
        loadConfig: async () => config,
        createRenderer: () =>
          ({
            renderComponent,
            dispose: vi.fn().mockResolvedValue(undefined),
          }) as unknown as StoryPreviewRenderer,
        rendererTemporaryRoot: () => previewsDir,
      },
      sessionTemp,
    );
    const controller = new AbortController();
    await service.exportImage(
      { appPath: 'app', storyPath: 'app/Button.stories.tsx', storyExport: 'Primary' },
      controller.signal,
      { priority: 'low', retainImage: false },
    );
    expect(renderComponent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ priority: 'low', signal: expect.any(AbortSignal) }),
    );
    expect(fs.existsSync(imagePath)).toBe(false);
  });
});
