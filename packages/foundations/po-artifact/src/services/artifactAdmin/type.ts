import type { WorkspaceConfigService } from '@agimon-ai/po-config';
import type { FileSystem } from '@agimon-ai/po-core/platform';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export interface ArtifactAdminOptions {
  readonly fs: FileSystem;
  readonly context: IoContext;
  /** The session's workspace checkout. */
  readonly workspaceRoot: string;
  readonly workspaceConfig: () => Pick<WorkspaceConfigService, 'read'> | undefined;
  readonly homeDirectory: string;
}

export interface ArtifactAdminSettings {
  /** The workspace's configured parent, relative to the workspace; absent means the default location. */
  readonly parent?: string;
  readonly file: string;
  readonly appliesTo: 'new sessions';
}
