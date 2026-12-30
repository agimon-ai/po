import { checkpointEvery, defineDoc, type ConversationId } from '@agimon-ai/po-agent';
import type { JsonValue } from '@agimon-ai/po-contract/json';

/** Public string identity belongs to Po, not the durable numeric ID namespace. */
export const SessionIdentityDoc = defineDoc({
  kind: 'po.session.identity',
  checkpointWhen: checkpointEvery(32),
  version: 1,
  scope: 'session',
  initial: () => ({ id: '', createdAt: 0, parentSessionId: '' }),
});

export const SessionMetadataDoc = defineDoc({
  kind: 'po.session.metadata',
  checkpointWhen: checkpointEvery(32),
  version: 1,
  scope: 'session',
  // `groups`, `bot`, `botRevision` and `mentions` arrived after version 1 shipped: older sessions have no field, so
  // readers default them. `bot` is the host-owned trusted assistant marker; `botRevision` counts its changes, apart from
  // Calendar's. po-assistant-terminology: ignore - `bot` and `botRevision` are persisted keys and stay unchanged.
  // `mentions` holds the sessions the person named to this one: `active` until it compacts, then `expired`.
  initial: () => ({
    name: '',
    workspaceRoot: '',
    execution: '',
    laneName: 'main',
    groups: [] as string[],
    // po-assistant-terminology: ignore - persisted metadata key
    bot: null as { wakePeriodMs?: number } | null,
    // po-assistant-terminology: ignore - persisted metadata key
    botRevision: 0,
    mentions: { active: [] as string[], expired: [] as string[] },
  }),
});

export const FastModeDoc = defineDoc({
  kind: 'po.fast-mode',
  checkpointWhen: checkpointEvery(32),
  version: 1,
  scope: 'session',
  initial: (): { enabled: boolean } => ({ enabled: false }),
});

// Blocks local agent turns so a remote MCP agent can work without the local model acting.
export const AgentLockDoc = defineDoc({
  kind: 'po.agent-lock',
  checkpointWhen: checkpointEvery(32),
  version: 1,
  scope: 'session',
  initial: (): { locked: boolean } => ({ locked: false }),
});

export const LabelsDoc = defineDoc({
  kind: 'po.labels',
  checkpointWhen: checkpointEvery(32),
  version: 1,
  scope: 'session',
  initial: () => ({ labels: {} as Record<string, string> }),
});

export type IdentityHistory = { items: { seq: number; data: JsonValue }[] };

/**
 * Profile identity entries of one conversation, written in the identity entry's commit, so a transcript page finds
 * the avatar in effect without scanning backwards. Rewindable with `asOf` forks: a fork keeps only the identities
 * written before its fork point. Sessions written before this document have no entries and show the default avatar.
 */
export const IdentityHistoryDoc = defineDoc({
  kind: 'po.identity-history',
  checkpointWhen: checkpointEvery(32),
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: (): IdentityHistory => ({ items: [] }),
});

/**
 * External session identity is independent of the currently selected conversation. A fork's source is its
 * `ConversationRecord.parent`; stores written before that remain readable with an ignored `branches` field.
 */
export const DurableNavigationDoc = defineDoc<{ activeConversationId: ConversationId | null }>({
  kind: 'po.navigation',
  checkpointWhen: checkpointEvery(32),
  version: 1,
  scope: 'session',
  initial: () => ({ activeConversationId: null }),
});
