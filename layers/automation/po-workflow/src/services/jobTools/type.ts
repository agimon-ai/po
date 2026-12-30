import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import type { FileSystem, Shell } from '@agimon-ai/po-core/platform';
import type { PoWorkflowChildrenSession, PoWorkflowContextService } from '@agimon-ai/po-core/workflow';

import type { WorkflowHost } from '../workflowHost/type';
import type { WorkflowScriptJson, WorkflowScriptResult } from '../workflowScript/type';

/** The call context `fs` and `shell` methods take, carrying the abort signal. */
export type WorkflowJobToolsCallContext = Parameters<FileSystem['readTextFile']>[1];

/** Passed once to the trusted index.mjs default-export factory for this managed session. */
export interface WorkflowJobToolsContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly workflow: PoWorkflowContextService;
  readonly fs: FileSystem;
  readonly shell: Shell;
  /** Caller-bound runtime acceptance check, absent outside an authorised consumer session. */
  readonly acceptedArtifacts?: PoWorkflowChildrenSession['acceptedArtifacts'];
  readonly signal: AbortSignal;
  /** Aborts with the session; pass it to `fs` and `shell` calls made outside an exec. */
  readonly context: WorkflowJobToolsCallContext;
}

/** What `bind(run)` receives: `context` aborts with this exec run as well as the session. */
export interface WorkflowJobToolsRun extends PoCodemodeRun {
  readonly context: WorkflowJobToolsCallContext;
  /** Bounded shell-free argv bridge, cancelled when this exec or session ends. */
  runJson(input: {
    command: string;
    args?: readonly string[];
    input?: WorkflowScriptJson;
  }): Promise<WorkflowScriptResult>;
}

export interface WorkflowJobToolsOptions extends Omit<WorkflowJobToolsContext, 'context' | 'acceptedArtifacts'> {
  readonly directory: string;
  readonly workflowHost: Pick<WorkflowHost, 'importJobTools'> &
    Partial<Pick<WorkflowHost, 'spawn' | 'platform' | 'signal'>>;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export interface WorkflowJobTools {
  readonly namespace: PoCodemodeNamespace;
  readonly skill: PoHeadlessResource;
  dispose(): void;
}
