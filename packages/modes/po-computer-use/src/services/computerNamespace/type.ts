import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type { ComputerDelegate } from '@agimon-ai/po-core/liveDesktop';

import type { ComputerUseObservationOptions } from '../../types/computerUse';

/** The tool bodies the namespace shares with the direct tools. Results are never thrown, only marked `isError`. */
export interface ComputerNamespaceOperations {
  state(
    parameters: ComputerUseObservationOptions & { saveScreenshot?: boolean },
    signal: AbortSignal,
    options?: { trimForModel?: boolean },
  ): Promise<PoHeadlessToolResult>;
  act(
    parameters: Record<string, unknown>,
    signal: AbortSignal,
    options?: { trimForModel?: boolean },
  ): Promise<PoHeadlessToolResult>;
  run(
    parameters: {
      scriptPath: string;
      input: unknown;
      trusted?: boolean;
      includeScreenshot?: boolean;
    },
    signal: AbortSignal,
    options?: { trimForModel?: boolean },
  ): Promise<PoHeadlessToolResult>;
  stop(signal: AbortSignal): Promise<{ phase: string }>;
}

export interface ComputerNamespaceDependencies {
  sessionId: string;
  request: {
    policy: PoApprovalPolicy;
    /** Ending access also needs the person, or the next request would have to ask for it all over again. */
    stopPolicy: PoApprovalPolicy;
    targets(signal: AbortSignal): Promise<unknown>;
    activate(input: unknown, approvalId: string | undefined, signal: AbortSignal): Promise<unknown>;
  };
  operations?: ComputerNamespaceOperations;
  /** True only while the grant, the setting, Desktop and the selected mode all hold. */
  isActive(): boolean;
  /** Aborts, for good, when the grant this namespace was registered for ends. */
  lifetime: AbortSignal;
}

export interface DelegatedNamespaceDependencies {
  readonly sessionId: string;
  readonly delegate: ComputerDelegate;
  readonly recording: {
    readonly startPolicy: PoApprovalPolicy;
    readonly finishPolicy: PoApprovalPolicy;
    status(): Promise<string>;
    start(requestId: unknown, approvalId: string | undefined, signal: AbortSignal): Promise<{ recording: string }>;
    finish(
      requestId: unknown,
      signal: AbortSignal,
    ): Promise<{ phase: string; recording: 'saved'; artifact: string } | { phase: string; recording: 'error' }>;
  };
  readonly lifetime: AbortSignal;
}
