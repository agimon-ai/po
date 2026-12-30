import { requireStyleSystemHost, type StyleSystemHost } from '../host';

import { getAppDesignSystemConfig } from '../../config';
import { isContained } from '../../utils/fsHelpers';
import { sha256Hex } from '../../utils/portable';
import { withRenderSlot } from '../../utils/renderSlots';
import { TemplatesManagerService } from '../../utils/TemplatesManagerService';
import { createDefaultBundlerService, getBundlerService } from '../BundlerService';
import { StoriesIndexService } from '../StoriesIndexService';
import type { StoryPreviewInput, StoryPreviewResult, StoryPreviewServiceOptions } from './types';

const STORY_FILE_PATTERN = /\.stories\.(?:ts|tsx)$/;
const STORY_EXPORT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const UTF8_ENCODING = 'utf8';

interface OwnedPreview {
  artifactDirectory: string;
}

/** Builds and owns disposable, self-contained HTML previews for exact story exports. */
export class StoryPreviewService {
  private workspaceRoot: Promise<string> | undefined;
  private readonly host: StyleSystemHost | undefined;
  private readonly storiesIndexFactory: NonNullable<StoryPreviewServiceOptions['storiesIndexFactory']>;
  private readonly configLoader: NonNullable<StoryPreviewServiceOptions['configLoader']>;
  private readonly bundlerFactory: NonNullable<StoryPreviewServiceOptions['bundlerFactory']>;
  private readonly previews = new Map<string, OwnedPreview>();

  private requireHost(): StyleSystemHost {
    return requireStyleSystemHost(this.host, 'StoryPreviewService');
  }

  constructor(options: StoryPreviewServiceOptions = {}) {
    this.host = options.host;
    this.workspaceRoot =
      options.workspaceRoot !== undefined
        ? Promise.resolve(options.host ? options.host.path.resolve(options.workspaceRoot) : options.workspaceRoot)
        : undefined;
    this.storiesIndexFactory =
      options.storiesIndexFactory ??
      ((workspaceRoot, storyFilePath) =>
        new StoriesIndexService({
          workspaceRoot,
          host: this.requireHost(),
          storyFiles: [storyFilePath],
          searchRoots: [],
        }));
    this.configLoader = options.configLoader ?? getAppDesignSystemConfig;
    this.bundlerFactory =
      options.bundlerFactory ??
      ((config) => (config.bundler ? getBundlerService(config.bundler) : createDefaultBundlerService()));
  }

  async build(input: StoryPreviewInput): Promise<StoryPreviewResult> {
    if (!STORY_EXPORT_PATTERN.test(input.storyExport)) {
      throw new Error('storyExport must be an exact JavaScript named export');
    }

    const host = this.requireHost();
    const { fs, path } = host;
    const root = path.resolve(await (this.workspaceRoot ??= TemplatesManagerService.getWorkspaceRoot(undefined, host)));
    const workspaceRoot = await fs.realpath(root);
    const appPath = await this.resolveContainedPath(workspaceRoot, input.appPath, 'appPath');
    const storyFilePath = await this.resolveContainedPath(workspaceRoot, input.storyFilePath, 'storyFilePath');
    if (!STORY_FILE_PATTERN.test(storyFilePath)) {
      throw new Error('storyFilePath must name a .stories.ts or .stories.tsx file');
    }

    const index = this.storiesIndexFactory(workspaceRoot, storyFilePath);
    await index.initialize();
    const component = index.getComponentByFilePath(storyFilePath);
    if (!component) {
      throw new Error(`Story file was not indexed: ${path.relative(workspaceRoot, storyFilePath)}`);
    }
    if (!component.storyExports.includes(input.storyExport)) {
      throw new Error(
        `Story export "${input.storyExport}" was not found. Available exports: ${component.storyExports.join(', ')}`,
      );
    }

    const [source, config] = await Promise.all([fs.readFile(storyFilePath, UTF8_ENCODING), this.configLoader(appPath)]);
    const bundler = this.bundlerFactory(config);
    const result = await withRenderSlot(() =>
      bundler.prerenderComponent({
        componentPath: storyFilePath,
        storyName: input.storyExport,
        args: input.args,
        darkMode: input.darkMode,
        appPath,
        themePath: config.themeProvider,
        cssFiles: config.cssFiles,
        rootComponent: config.rootComponent,
        unistylesConfig: config.unistylesConfig,
      }),
    );

    const htmlFilePath = await fs.realpath(result.htmlFilePath);
    const artifactDirectory = path.dirname(htmlFilePath);
    const artifactRoot = path.join(appPath, '.tmp');
    if (!isContained(artifactRoot, artifactDirectory, path)) {
      throw new Error('Bundler returned a preview artifact outside the project temporary directory');
    }

    const handle = globalThis.crypto.randomUUID();
    const html = await fs.readFile(htmlFilePath, UTF8_ENCODING);
    this.previews.set(handle, { artifactDirectory });

    return {
      handle,
      identity: {
        storyFilePath: path.relative(workspaceRoot, storyFilePath),
        storyExport: input.storyExport,
      },
      sourceFingerprint: await sha256Hex(source),
      html,
    };
  }

  async dispose(handle: string): Promise<boolean> {
    const preview = this.previews.get(handle);
    if (!preview) return false;
    this.previews.delete(handle);
    await this.requireHost().fs.rm(preview.artifactDirectory, { recursive: true, force: true });
    return true;
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.previews.keys()].map((handle) => this.dispose(handle)));
  }

  private async resolveContainedPath(root: string, inputPath: string, field: string): Promise<string> {
    if (!inputPath) throw new Error(`${field} is required`);
    const { fs, path } = this.requireHost();
    const candidate = path.isAbsolute(inputPath) ? inputPath : path.resolve(root, inputPath);
    const canonical = await fs.realpath(candidate);
    if (!isContained(root, canonical, path)) {
      throw new Error(`${field} must remain inside the workspace root`);
    }
    return canonical;
  }
}
