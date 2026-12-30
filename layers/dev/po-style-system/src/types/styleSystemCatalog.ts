import type { StoryPreviewExport } from './previewApi';

export interface StyleSystemSubsystem {
  id: string;
  label: string;
  source: 'config' | 'brand' | 'project';
  brand?: string;
}

export interface StyleSystemCatalogProject {
  effectiveRole?: 'host' | 'library' | 'unresolved';
  appPath: string;
  configPath: string;
  preset?: string;
  bundler?: string;
  subsystem?: StyleSystemSubsystem;
  settings: Record<string, unknown>;
  provenance: { presets: string[]; projectConfigPath?: string };
  error?: string;
}

export interface StyleSystemCatalogComponent {
  storyPath: string;
  title: string;
  tags: string[];
  exports: StoryPreviewExport[];
  projectPath?: string;
  shared: boolean;
  subsystem?: StyleSystemSubsystem;
  platform?: 'web' | 'native';
  /** Canonical directory + base filename with .native.stories.* / .stories.* stripped. */
  componentStem?: string;
}

export interface StyleSystemCatalogView {
  /** Internal discovery index, not part of the preview API. */
  packageManifests?: readonly string[];
  projects: StyleSystemCatalogProject[];
  components: StyleSystemCatalogComponent[];
  workspace?: { configPath: string; settings: Record<string, unknown>; sharedComponentTags: string[] };
  diagnostics: { path: string; message: string }[];
  truncated: boolean;
}

export interface StyleSystemCatalogRequest {
  refresh?: boolean;
}
