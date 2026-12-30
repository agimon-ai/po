import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { FileSystem, PoConfinedWriteService } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type {
  ScaffoldAddInput,
  ScaffoldCreateInput,
  ScaffoldPlan,
  ScaffoldPlanInput,
  ScaffoldPreview,
  ScaffoldResult,
  ScaffoldTemplate,
  ScaffoldWriter,
} from '../../types/scaffold';

export interface ScaffoldTemplatesOptions {
  readonly path: Path.Path;
  /** The checkout workspace paths are relative to; absent when the session has none. */
  readonly workspaceRoot?: string;
  /** This session's artifact folder, which `destination: 'artifact'` paths are relative to. */
  readonly artifactRoot?: string;
  /** Which reserved workflow artifact paths this session may write. */
  readonly workflowVisible?: ArtifactWorkflowVisibility;
  readonly fs: FileSystem;
  /** Host-bound confined workspace writer; when absent, workspace preview/create/add fail closed with 503. */
  readonly confinedWrite?: PoConfinedWriteService;
  /** A template file relative to the set root, or `''` when absent. Bytes are copied as they are. */
  readonly readTemplate: (file: string) => Promise<string | Uint8Array>;
  /** Replaces the default text-file writer. */
  readonly write?: ScaffoldWriter;
  /** How errors name the set. */
  readonly setName?: string;
}

export interface ScaffoldTemplates {
  list(): Promise<ScaffoldTemplate[]>;
  preview(input: ScaffoldCreateInput, signal: AbortSignal): Promise<ScaffoldPreview>;
  previewFeature(input: ScaffoldAddInput, signal: AbortSignal): Promise<ScaffoldPreview>;
  create(input: ScaffoldCreateInput, signal: AbortSignal): Promise<ScaffoldResult>;
  add(input: ScaffoldAddInput, signal: AbortSignal): Promise<ScaffoldResult>;
  /**
   * Renders a boilerplate with the checks `create` runs, and writes nothing: the caller publishes the files.
   * A `space` destination needs no root here; its paths are plain and relative to the Space.
   */
  plan(input: ScaffoldPlanInput, signal: AbortSignal): Promise<ScaffoldPlan>;
}
