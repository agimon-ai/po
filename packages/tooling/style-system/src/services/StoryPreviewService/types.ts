import type { BaseBundlerService } from '../BundlerService';
import type { StyleSystemHost } from '../host';
import type { DesignSystemConfig } from '../../config';
import type { StoriesIndexService } from '../StoriesIndexService';

export interface StoryPreviewInput {
  /** Project directory, relative to the workspace root or absolute. */
  appPath: string;
  /** Story file, relative to the workspace root or absolute. */
  storyFilePath: string;
  /** Exact named export to render. */
  storyExport: string;
  args?: Record<string, unknown>;
  darkMode?: boolean;
}

export interface StoryPreviewIdentity {
  /** Canonical workspace-relative story file path. */
  storyFilePath: string;
  /** Exact named export rendered from the story file. */
  storyExport: string;
}

export interface StoryPreviewResult {
  /** Opaque identifier used to dispose this owned artifact. */
  handle: string;
  identity: StoryPreviewIdentity;
  /** SHA-256 fingerprint of the story source used for this build. */
  sourceFingerprint: string;
  /** Self-contained HTML produced by the configured style-system bundler. */
  html: string;
}

export interface StoryPreviewServiceOptions {
  workspaceRoot?: string;
  /** Host filesystem/path/os adapter supplied by the composition root. */
  host?: StyleSystemHost;
  storiesIndexFactory?: (workspaceRoot: string, storyFilePath: string) => StoriesIndexService;
  configLoader?: (appPath: string) => Promise<DesignSystemConfig>;
  bundlerFactory?: (config: DesignSystemConfig) => BaseBundlerService;
}
