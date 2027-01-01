import type { PoApprovalPrompt } from './approval';
import type { PoNotificationRequest } from './notification';

export interface PoHeadlessClientRequest {
  kind: 'confirm' | 'select' | 'input';
  purpose?: 'feedback';
  title: string;
  message?: string;
  /** `icon` is a bounded image `data:` URL, as in a profile identity; a client may draw it beside the label. */
  options?: readonly { label: string; description?: string; icon?: string; value: string }[];
  initialValue?: string;
  multiline?: boolean;
  /** Set only by po-approval: a `select` of Approve/Deny the app draws as an approval card. */
  approval?: PoApprovalPrompt;
}

export interface PoHeadlessClient {
  /**
   * Operator-facing surface only: the body is flattened to one line and capped at 4096 characters
   * by schemas/notification.ts:73-83, and the model never sees it. Use session.admitPrompt to
   * reach the model.
   */
  notify(request: PoNotificationRequest): void | Promise<void>;
  request(request: PoHeadlessClientRequest, signal?: AbortSignal): Promise<unknown>;
  /** Only the currently visible feedback question, never an approval or queued request. */
  pendingFeedback?():
    | {
        id: string;
        kind: 'select' | 'input';
        title: string;
        message?: string;
        labels?: string[];
      }
    | undefined;
  /** Returns false for stale ids, queued requests and approvals. */
  answerFeedback?(id: string, value: string): boolean;
  /** Only the visible approval at the head of the dialog queue. */
  pendingApproval?(): PoApprovalPrompt | undefined;
  /** Refuses stale, queued, expired and duplicate answers. Voice cannot answer a human approval. */
  answerApproval?(id: string, decision: 'approved' | 'denied', channel: 'voice' | 'app'): boolean;
  /** Ignored once the session has closed, so a package can clear its status while it unwinds. */
  setStatus(source: string, text: string | undefined): void;
  appendComposerText?(text: string): void;
}
