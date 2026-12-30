import type {
  BaseBundlerService,
  ComponentRendererService,
  DesignSystemConfig,
  RenderSlotPriority,
  StyleSystemHost,
} from '@agimon-ai/po-style-system-tooling';

import type { StyleSystemPath } from '../stylePath';

export interface StoryPreviewBuildInput {
  appPath: string;
  storyPath: string;
  storyExport: string;
  args?: Record<string, unknown>;
  /** A shipped Po theme name; omitted renders the stylesheet default. */
  theme?: string;
  /** The scheme the person sees; with no theme it picks dark mode unless the project pins a colorScheme. */
  defaultColorScheme?: 'light' | 'dark';
}

export interface StoryPreviewExportImageOptions {
  /** Render slot priority. Defaults to 'normal'; background thumbnails pass 'low'. */
  priority?: RenderSlotPriority;
  /** Whether to retain the rendered PNG in temporaryDirectory. Defaults to true. */
  retainImage?: boolean;
}

export interface StoryPreviewBuildResult {
  handle: string;
  html: string;
  storyPath: string;
  storyExport: string;
  sourceSha256: string;
}

export interface StoryPreviewImageResult {
  data: string;
  mimeType: 'image/png';
  captureId: string;
  width: number;
  height: number;
  storyPath: string;
  storyExport: string;
  sourceSha256: string;
}

export type StoryPreviewRenderer = Pick<ComponentRendererService, 'renderComponent' | 'dispose'>;

export interface StoryPreviewFiles {
  realpath(filePath: string): Promise<string>;
  stat(filePath: string): Promise<{ size: number; isFile(): boolean }>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  readFile(filePath: string): Promise<Uint8Array>;
  mkdir(filePath: string, options: { recursive: true }): Promise<unknown>;
  writeFile(filePath: string, content: string, encoding: 'utf8'): Promise<void>;
  rm(filePath: string, options: { force?: boolean; recursive?: boolean }): Promise<void>;
}

export interface StoryPreviewServiceDependencies {
  files: StoryPreviewFiles;
  host?: StyleSystemHost;
  path?: StyleSystemPath;
  invalidateConfig?(): void;
  loadConfig(appPath: string): Promise<DesignSystemConfig>;
  createBundler(
    config: DesignSystemConfig,
  ): Pick<BaseBundlerService, 'prerenderComponent'> | Promise<Pick<BaseBundlerService, 'prerenderComponent'>>;
  createRenderer(config: DesignSystemConfig, appPath: string, temporaryDirectory?: string): StoryPreviewRenderer;
  rendererTemporaryRoot(): string;
  createHandle(): string;
}
