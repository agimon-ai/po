import type { SessionRef } from '../../schemas/protocolSessionContract';
import type {
  ActivityRunPage,
  ActivityRunRequest,
  GroupedTranscriptPage,
  GroupedTranscriptPageRequest,
  TranscriptItemsPage,
  TranscriptItemsRequest,
} from '../../schemas/sessionProtocol';

/**
 * A session another host runs (a sandbox container) and this host mirrors. Its `po.session` object forwards every
 * member to `session` instead of building a runtime here.
 */
export interface AgentSessionForward {
  /** The held `po.session` reference on the host that runs the session; calls carry the caller's abort signal. */
  readonly session: SessionRef;
  /** Optional grouped transcript reader forwarded to the remote host's `po.session.transcript` contract. */
  readonly readGroupedTranscriptPage?: (
    args: GroupedTranscriptPageRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<GroupedTranscriptPage>;
  /** Optional item history readers forwarded to the remote host's po.session.history contract. */
  readonly readTranscriptItems?: (
    args: TranscriptItemsRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<TranscriptItemsPage>;
  readonly readActivityRun?: (args: ActivityRunRequest, options?: { signal?: AbortSignal }) => Promise<ActivityRunPage>;
  /** False while the link to that host is down. Calls then fail at once instead of waiting for it to return. */
  connected(): boolean;
}
