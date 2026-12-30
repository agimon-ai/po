import type { PoApprovalPrompt, PoApprovalService } from '@agimon-ai/po-core/approval';
import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';
import type { PoNotificationRequest } from '@agimon-ai/po-core/notification';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { ApprovalCardWire } from '../../types/approvalActivity';
import type { ApprovalFolderService } from '../approvalFolder/type';
import type {
  ApprovalDecideContext,
  ApprovalDecision,
  ApprovalEscalateInput,
  ApprovalRoot,
  LiveReviewRequest,
} from '../approvalRoot/type';
import type { ApprovalRecord } from '../approvalStore/type';

/** Bind before session activation. Reactivation alone does not authorize replay. */
export interface ApprovalParticipation {
  bindDecision?(
    sessionId: string,
    handler: (
      id: string,
      revision: number,
      decision: ApprovalDecision,
      context: ApprovalDecideContext,
    ) => Promise<void>,
  ): () => void;
  isEnabled(): boolean;
  onChange(listener: () => void): () => void;
  canResume(input: {
    approvalId: string;
    decidedBy?: string;
    ownerOnly: boolean;
    stage: 'execute' | 'continue';
  }): boolean | Promise<boolean>;
}
export const APPROVAL_PARTICIPATION_CONTRACT = defineServiceContract<ApprovalParticipation>()(
  'po/approval-participation',
  {
    scope: 'session',
    description: 'Current assistant participation and authorization for approval execution and continuation.',
  },
);

interface ApprovalContinuation {
  verify(id: string): Promise<void>;
  deliver(id: string, state: ApprovalRecord['state'], text: string, recheck?: () => Promise<boolean>): Promise<void>;
}

export const APPROVAL_CONTINUATION_CONTRACT = defineServiceContract<ApprovalContinuation>()(
  'po/approval-continuation',
  {
    scope: 'session',
    description: 'Host-owned checks and attributed delivery for approvals in a delegated session.',
  },
);
/** The same contract under its earlier name, still imported by hosts. */
export const APPROVAL_CONTINUATION_SERVICE = APPROVAL_CONTINUATION_CONTRACT;

type ApprovalSessionNotificationOptions =
  | {
      notify?: undefined;
      /** Optional error sink for non-blocking notification failures. */
      onError?: (context: string, error: unknown) => void;
    }
  | {
      /** Tells the person a new request is waiting; a lost notice never blocks the request. */
      notify: (request: PoNotificationRequest) => void | Promise<void>;
      /** Required error sink for non-blocking notification failures whenever notify is supplied. */
      onError: (context: string, error: unknown) => void;
    };

export type ApprovalSessionOptions = {
  root: ApprovalRoot;
  sessionId: string;
  /** Where outcomes go; without it they wait for a session that can receive them. */
  session?: Pick<PoHeadlessSession, 'admitMessage' | 'lifecycle' | 'admissionReady' | 'admissionSignal'>;
  participation?: ApprovalParticipation;
  continuation?: ApprovalContinuation;
  /** Renders notice text in the person's language; English when absent. */
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string>>) => string;
  /** Writes `approvals/<folder>/` bundles in this session's artifacts; without it no folder is made. */
  folders?: ApprovalFolderService;
} & ApprovalSessionNotificationOptions;

export interface ApprovalSession {
  revokeReviewReceipt(id: string, revision: number, context: ApprovalDecideContext): Promise<void>;
  /** Attach when namespaces, tools and message admission are ready. Idempotent. */
  start(): void;
  readonly service: PoApprovalService & {
    reviewLive?(request: LiveReviewRequest): Promise<Record<string, unknown> | undefined>;
  };
  /** Always returns undefined; tool approvals are app-only and cannot be answered through Voice. */
  voiceCurrent(
    context?: ApprovalDecideContext,
  ): Promise<(PoApprovalPrompt & { readonly revision: number }) | undefined>;
  /** Always returns false; tool approvals are app-only and cannot be decided through Voice. */
  voiceAnswer(
    approvalId: string,
    decision: 'approved' | 'denied',
    revision?: number,
    context?: ApprovalDecideContext,
  ): Promise<boolean>;
  /** Takes back this session's own pending request; undefined when it was not pending here. */
  withdraw(id: string): Promise<ApprovalRecord | undefined>;
  /**
   * Appends agent evidence to this session's own pending request; see `ApprovalRoot.attachEvidence`. When it adds
   * artifacts or a report, the approval's folder is written and the returned record names it in `artifactFolder`.
   */
  attachEvidence(input: unknown): Promise<ApprovalRecord>;
  /** Creates (or refreshes) the `approvals/<folder>/` bundle of this session's own pending request, keeping its revision. */
  folder(id: string): Promise<string>;
  /** Optional decision-only escalation for the nominated highest-authority member. */
  escalate(
    input: Omit<ApprovalEscalateInput, 'sessionId'>,
  ): Promise<{ readonly id: string; readonly deduplicated?: true }>;
  /** This session's open requests as the Activity card shows them, oldest first. */
  cards(): Promise<ApprovalCardWire[]>;
  /** Fires when this session's requests change. */
  onChanged(listener: () => void): () => void;
  /** The person's answer from the app; refuses another session's request or a stale revision. */
  decide(
    id: string,
    revision: number,
    decision: ApprovalDecision,
    feedback?: string,
    context?: ApprovalDecideContext,
  ): Promise<void>;
  /** Clears an approved call this session can no longer run. */
  dismiss(id: string): Promise<void>;
  dispose(): void;
}

/** What the session root shares with its routes and tools; undefined while no queue is bound. */
export interface ApprovalSessionRoot {
  translate?(key: string, fallback: string): string;
  current(): ApprovalSession | undefined;
  /** Fires when the session's bound approval session changes or its requests change. */
  onChanged?(listener: () => void): () => void;
}
