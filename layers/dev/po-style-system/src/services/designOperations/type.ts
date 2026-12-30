import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Context } from 'effect';

import type { StoryPreviewMetadataView } from '../../types/previewApi';
import type { DesignCheckReport, DesignVerificationResult } from '../designCheck';
import type { DesignCheckFileSystem } from '../designCheck/type';
import type { StoryPreviewService } from '../storyPreview';
import type { StyleSystemPath } from '../stylePath';
import type { StyleIndexes } from '../workspaceEngine';

export interface DesignMetadataInput {
  storyPath: string;
  appPath?: string;
}
export interface DesignCheckInput {
  targetPath: string;
  reportPath?: string;
}
export interface DesignVerifyInput {
  reportPath: string;
}
export interface DesignPreviewInput {
  appPath: string;
  storyPath: string;
  storyExport: string;
  theme?: string;
  outputPath?: string;
}
export interface DesignPreviewResult {
  storyPath: string;
  storyExport: string;
  sourceSha256: string;
  html?: string;
  outputPath?: string;
  /** CLI output compatibility only. The build is already disposed, not reusable. */
  handle: string;
}
export interface DesignOperations {
  metadata(input: DesignMetadataInput, signal: AbortSignal): Promise<StoryPreviewMetadataView>;
  check(input: DesignCheckInput, signal: AbortSignal): Promise<DesignCheckReport>;
  verify(input: DesignVerifyInput, signal: AbortSignal): Promise<DesignVerificationResult>;
  preview(input: DesignPreviewInput, signal: AbortSignal): Promise<DesignPreviewResult>;
}
export interface DesignOperationFiles extends DesignCheckFileSystem {
  writeFile(filePath: string, content: string): Promise<void>;
}
export interface DesignOperationsOptions {
  readonly indexes?: StyleIndexes;
  invocation?: Context.Service.Shape<typeof PoInvocation>;
  fs?: FileSystem;
  path: StyleSystemPath;
  /** Explicit Node-only CLI adapter. Session roots supply fs instead. */
  files?: DesignOperationFiles;
  workspaceRoot: string;
  cwd: string;
  previews: Pick<StoryPreviewService, 'metadata' | 'build' | 'dispose'>;
  /** The scheme the person sees; preview passes it on when no theme is named. */
  colorScheme?: () => 'light' | 'dark' | undefined;
}

export interface PortableDesignOperations extends DesignOperations {
  readonly capabilities: import('../designCapabilities').DesignCapabilities;
  discover(
    input: { targetPath: string },
    signal: AbortSignal,
  ): Promise<{
    component: StoryPreviewMetadataView;
    storyExport: string;
    tokens: readonly string[];
  }>;
}
