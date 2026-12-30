import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { WarmRendererResult, WarmRendererToolName } from '@agimon-ai/po-style-system-tooling';

import type { RenderImageMetadata } from '../../types/renderImages';
import type { RenderProvenance } from '../../types/renderProvenance';
import type { DesignOperations } from '../designOperations/type';
import type { createStoryReview } from '../storyReview';
import type { StoryReviewInput, StoryReviewResolution } from '../storyReviewContext/type';
import type { StyleSystemPath } from '../stylePath';

/** The slice of the warm renderer the namespace calls, so tests can pass a fake. */
export interface DesignRenderer {
  call(tool: WarmRendererToolName, input: Record<string, unknown>, signal?: AbortSignal): Promise<WarmRendererResult>;
  restart(): Promise<void>;
}
export interface DesignStoryInput {
  storyPath?: string;
  storyExport?: string;
  targetPath?: string;
  interactions?: unknown;
  componentName: string;
  appPath: string;
  storyName?: string;
  darkMode?: boolean;
  width?: number;
  height?: number;
  selector?: string;
}
export interface DesignVisualPublication {
  /** path is the artifact: copy, usable as a canvas story node's ref.capture; absent when the copy failed. */
  readonly artifacts?: readonly (RenderImageMetadata & { readonly path?: string })[];
  readonly warnings?: readonly string[];
}
/** Render output remains usable by image(), whether or not persistence is available. */
export interface DesignVisualResult extends DesignVisualPublication {
  readonly text: string;
  readonly images: readonly { readonly data: string; readonly mimeType: string }[];
  /** The renderer's temporary screenshot file; old files are cleaned up, so copy it promptly. */
  readonly imagePath?: string;
}
/** What one call resolves and renders against: the session's checkout, or a subagent's leased one. */
export interface DesignChildScope {
  readonly workspaceRoot: string;
  readonly cwd: string;
  resolveStory?: (input: StoryReviewInput) => Promise<StoryReviewResolution>;
  readonly renderer: DesignRenderer;
  readonly operations: DesignOperations;
  readonly nativeStoryApp?: (componentName: string, appPath: string) => Promise<string | undefined>;
}
export interface DesignNamespaceOptions {
  sessionId: string;
  workspaceRoot: string;
  cwd: string;
  fs: FileSystem;
  path: StyleSystemPath;
  operations: DesignOperations;
  resolveStory?: DesignChildScope['resolveStory'];
  requests?: { disposition(input: Record<string, unknown>): Promise<unknown> };
  reviews?: ReturnType<typeof createStoryReview>;
  reviewEnabled?: () => boolean;
  planning?: () => boolean;
  reconcile?: () => Promise<unknown>;
  approvals?: Partial<
    Record<
      'requestTargetApproval' | 'applyStyleRuleProposal',
      { policy: PoApprovalPolicy; execute(input: unknown, approved?: PoCodemodeRun['approvedCall']): Promise<unknown> }
    >
  >;
  assertAvailable?: () => void;
  /** The scheme the person sees; componentVisual uses it when darkMode is omitted. */
  colorScheme?: () => 'light' | 'dark' | undefined;
  /** The app that must render a native story when the admitted appPath cannot; undefined keeps it. */
  nativeStoryApp?: (componentName: string, appPath: string) => Promise<string | undefined>;
  onVisual?: (
    input: DesignStoryInput,
    result: DesignVisualResult,
    signal: AbortSignal,
    provenance?: RenderProvenance,
  ) => Promise<DesignVisualPublication>;
  /** Runs work against a subagent's checkout; absent means subagents cannot call design. */
  childScope?: <R>(
    child: { readonly cwd: string; readonly environment: Readonly<Record<string, string | undefined>> },
    signal: AbortSignal,
    work: (scope: DesignChildScope) => Promise<R>,
  ) => Promise<R>;
}
