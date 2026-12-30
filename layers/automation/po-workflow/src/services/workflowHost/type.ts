import type {
  PoHostNetworkService,
  PoHostProcessService,
  PoHostRuntimeService,
  PoHostTerminalService,
  PoModuleLoaderService,
} from '@agimon-ai/po-contract';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { ScopedHostRegistries } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';
import type { LockOptions } from 'proper-lockfile';

import type {
  WorkflowProcess,
  WorkflowPromptReader,
  WorkflowSignal,
  WorkflowSpawnOptions,
} from '../../dataTypes/workflowPlatform';
import type { WorkflowRunWait } from '../../schemas/workflowEngine';
import type { ServeTerminalOptions, TerminalSocketServer } from '../NativeTerminalService/terminalSocket';
import type {
  NativeTerminalDependencies,
  NativeTerminalSpawnInput,
  NativeTerminalViewer,
  WorkflowNativeTerminal,
} from '../NativeTerminalService/types';
import type { StepPaneLauncher } from '../stepExecutor/type';
import type { CommandStepRequest, StepExecution, StepExecutor } from '../workflowEngine/type';
import type { WorkflowPolicyTable } from '../workflowServices/type';
import type { NativeTerminalBridge } from '../WorkflowTerminalService/types';

/** A durable session activation, not an operating-system process. */
export interface WorkflowHostOwner {
  readonly token: string;
  readonly generation: number;
}

/** The owning host implements these operations atomically in its durable storage.
 * Every mutation must fence against owner.token and owner.generation in the same transaction.
 * Lock release must match its acquisition, so an old release cannot unlock a newer claimant.
 */
export interface WorkflowDurableHost {
  readonly owner: WorkflowHostOwner;
  assertOwnership(): void;
  isOwnerAlive(owner: WorkflowHostOwner): boolean;
  /** Arm recovery before publishing a running record, disarm after publishing its final state. */
  setRunActive?(runId: string, active: boolean): Promise<void>;
  /** The host's policy registrations, shared only among its workspace mounts. */
  readonly policyTable?: WorkflowPolicyTable;
  /** Reopen a recorded launcher in this activation's own host, without prompting it. */
  reviveLauncher?(sessionId: string): Promise<'revived' | 'not_found'>;
  /** Bind a direct launch's verified member to its registered run before execution. */
  registerLaunchAuthority?(
    runId: string,
    sessionId: string,
    member: PoSessionStarter,
    fingerprint: string,
  ): Promise<void>;
  /** Prepare a handoff from an adopted predecessor, not permission to replay its execution. */
  prepareRecoveryAuthority?(
    previousRunId: string,
    sessionId: string,
    fingerprint: string,
    parked?: WorkflowRunWait,
  ): Promise<(runId: string, fingerprint: string) => Promise<void>>;
  /** Journal an attempt before effects, and reuse its durable completion on replay. */
  executeStep?(
    request: Pick<CommandStepRequest, 'env' | 'stepName' | 'attempt'>,
    start: (recordRef: (ref: StepExecution['ref']) => void) => Promise<StepExecution>,
  ): Promise<StepExecution>;
  interruptionReason?(runKey: string): string | undefined;
  openArtifact(path: string): Promise<WorkflowArtifactFile | undefined>;
  writeExclusive(path: string, content: string | Uint8Array): Promise<void>;
  publishExclusive(source: string, destination: string): Promise<void>;
  acquireRecoveryLock(path: string, options: LockOptions): Promise<() => Promise<void>>;
}

/** Native operations not represented by po/fs or po/shell. */
export interface WorkflowHost {
  /** The preset applied when a step omits selection.preset. Never request it as a package override. */
  readonly implicitStepPreset?: string;
  readonly durable?: WorkflowDurableHost;
  readonly stepExecutor?: StepExecutor;
  readonly launchPane?: StepPaneLauncher;
  readonly processId: number;
  readonly executablePath: string;
  readonly platform: string;
  readonly isElectron: boolean;
  /** zsh when executable, otherwise the host's POSIX shell. */
  readonly shellPath: string;
  /** This host runs no commands, such as a Worker without a container: the runtime mounts without `po/shell`. */
  readonly noShell?: true;
  /**
   * Every run-file write goes through this host's own file service, whose watch reports it, so run
   * observers need no periodic safety-net sweep. A sweep would also keep an idle edge object awake.
   */
  readonly observesAllRunWrites?: boolean;
  /** The largest file this host's storage keeps at a path; unset means the 32 MiB whole-file limit. */
  maxFileBytes?(path: string): number;
  writeStdout(text: string): void;
  writeStderr(text: string): void;
  onSignal(signal: WorkflowSignal, listener: () => void): () => void;
  readonly registries?: ScopedHostRegistries;
  createTerminal(dependencies?: NativeTerminalDependencies): WorkflowNativeTerminal;
  serveTerminal(options: ServeTerminalOptions): Promise<TerminalSocketServer>;
  connectTerminal(): NativeTerminalBridge;
  createPrompt(): WorkflowPromptReader;
  /** Native cached import of a trusted workflow tools entry. Never called while parsing YAML. */
  importJobTools(path: string): Promise<unknown>;
  openArtifact(path: string): Promise<WorkflowArtifactFile | undefined>;
  writeExclusive(path: string, content: string | Uint8Array): Promise<void>;
  publishExclusive(source: string, destination: string): Promise<void>;
  acquireRecoveryLock(path: string, options: LockOptions): Promise<() => Promise<void>>;
  setMode(path: string, mode: number): Promise<void>;
  spawn(command: string, args: readonly string[], options: WorkflowSpawnOptions): WorkflowProcess;
  signal(processId: number, signal: WorkflowSignal | 0): void;
  inspectProcesses(columns: 'command' | 'parents' | 'groups' | 'identity', processId?: number): string;
  readTerminalState(): string | undefined;
  restoreTerminalState(state?: string): void;
}

/** Only session composition may supply this verifier. Reject project scripts,
 * hooks and stale or foreign grants. Revalidate at dispatch and on each PTY
 * operation. The supervisor owns environment injection, leases and cleanup. */
export interface WorkflowPtyHost {
  verify(request: Readonly<Omit<NativeTerminalSpawnInput, 'env'>>):
    | {
        trustClass: 'trusted-session' | 'untrusted-project';
        authority: string;
        actor: string;
        orgId: string;
        incarnation: number;
        workspaceRevision: string;
        approvedOperation: string;
        /** Opens only the verified operation, never caller-supplied shell text. */
        open(): Promise<WorkflowPty>;
      }
    | undefined;
}

export interface WorkflowPty extends Pick<NativeTerminalViewer, 'snapshot' | 'resize'> {
  readonly pid: number;
  readonly ended: Promise<number>;
  /** A command grant alone never authorizes arbitrary interactive input. */
  approveInput(data: string): (() => Promise<void>) | undefined;
  kill(): Promise<void>;
}

/** Environment and directories are admitted by the composition root, never discovered here. */
export interface WorkflowHostOptions {
  readonly registries?: ScopedHostRegistries;
  readonly invocation?: import('../workflowInvocation').WorkflowInvocation;
  readonly pty?: WorkflowPtyHost;
  readonly durable?: WorkflowDurableHost;
  readonly stepExecutor?: StepExecutor;
  readonly launchPane?: StepPaneLauncher;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  readonly temporaryDirectory?: string;
  readonly hostRuntime?: PoHostRuntimeService;
  readonly hostProcess?: PoHostProcessService;
  readonly hostNetwork?: PoHostNetworkService;
  readonly hostTerminal?: PoHostTerminalService;
  readonly moduleLoader?: PoModuleLoaderService;
  readonly fs?: FileSystem;
  readonly path?: Path.Path;
}

/** An export pinned to one opened inode, never reopened by pathname. */
export interface WorkflowArtifactFile {
  readonly size: number;
  readonly modifiedAt: string;
  readonly version: string;
  readRange(start: number, end: number): Promise<Uint8Array | undefined>;
  stream(start: number, end: number): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}
