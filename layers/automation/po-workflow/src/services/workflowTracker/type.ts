import type { PoAsyncContextService, PoModuleLoaderService } from '@agimon-ai/po-contract';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoAgentRunService } from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { TeamInlineRunEvent } from '@agimon-ai/po-session/delegation';

import type { DynamicWorkflowSnapshot } from '../../types/dynamicWorkflow';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export interface WorkflowTracker {
  start(execution: PoHeadlessExecutionContext): Promise<void>;
  namespace(lifetime: AbortSignal): PoCodemodeNamespace;
  snapshot(): DynamicWorkflowSnapshot;
  /** `session` marks a dynamicWorkflow.agent child session rather than a Team lane. */
  inlineRun(event: TeamInlineRunEvent & { readonly session?: true }): void;
  /** The run the calling step's earlier execution started for `promptHash`; call in the team.run caller's context. */
  previousInlineRun(sessionId: string, promptHash: string): string | undefined;
  dispose(): Promise<void>;
}
export interface WorkflowTrackerOptions {
  sessionId: string;
  runtime?: WorkflowRuntimeContext;
  artifactRoot?: () => Promise<string | undefined>;
  closeReason?: () => 'released' | 'host_shutdown' | undefined;
  publish?: (snapshot: DynamicWorkflowSnapshot) => void;
  now?: () => number;
  /** The session's agent-run service, read per call so a reloaded provider is picked up. */
  agentRun?: () => PoAgentRunService | undefined;
  readonly asyncContext?: PoAsyncContextService;
  readonly moduleLoader?: PoModuleLoaderService;
}
export interface WorkflowTrackerMount extends WorkflowTrackerOptions {
  /** The session plugin's scope: owns the code-mode registration, the team event listener and the resume answer. */
  scope: Pick<PoServerScopeService, 'on' | 'answer' | 'follow'>;
  /** Reports recoverable tracker problems; the session's notice by default. */
  warn?: (message: string) => void;
  agent?: PoHeadlessHostService;
  /** Ends every namespace binding when the session plugin stops. */
  signal: AbortSignal;
}

export interface DynamicWorkflowRecord {
  sessionId: string;
  sourceHash: string;
  status: 'running' | 'interrupted' | 'stopped' | 'completed' | 'failed';
  roots: {
    workflowId: string;
    ordinal: number;
    inputHash: string;
    status: DynamicWorkflowRecord['status'];
    runKey?: string;
  }[];
  revision: number;
  runs?: import('../../types/dynamicWorkflow').DynamicWorkflowRun[];
}
export interface JournalEntry {
  ordinal: number;
  path: ({ workflowId: string } | { foreachIndex: number } | { stepId: string })[];
  output: unknown;
}
