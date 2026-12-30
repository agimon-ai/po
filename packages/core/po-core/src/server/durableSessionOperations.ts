import type { Conversation, Harness } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';
import { SessionIdentityDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';

import { SESSION_ASSISTANT_CHANGED_FRAME, SESSION_GROUPS_CHANGED_FRAME } from '../schemas/sessionProtocol';
import { abandonSubagent } from '../services/durableSubagents';
import type { DirectHarnessFrame } from '../types/server/directHarnessRuntime';
import type {
  DirectHarnessDurableOperations,
  LiveSessionMetadataChange,
} from '../types/server/durableSessionOperations';

/** What the session operations borrow from the lane runtime that owns the Harness. */
export interface DurableSessionOperationsHost {
  readonly harness: Harness;
  /** The lane's current conversation, which navigation can fork. */
  conversation(this: void): Conversation;
  readonly context: Context;
  /** Runs a write under the lane's storage quarantine guard. */
  writable<T>(this: void, work: () => Promise<T>): Promise<T>;
  /** Throws unless this is the main lane. */
  mainOnly(this: void): void;
  emit(this: void, frame: DirectHarnessFrame): void;
}

/** The Po session operations over one lane's Harness. */
export function durableSessionOperations({
  harness,
  conversation,
  context,
  writable,
  mainOnly,
  emit,
}: DurableSessionOperationsHost): Omit<DirectHarnessDurableOperations, 'conversationId'> {
  let persist: ((change: LiveSessionMetadataChange) => Promise<void>) | undefined;
  return {
    bindMetadataWriter(write) {
      mainOnly();
      persist = write;
    },
    async setName(name) {
      mainOnly();
      await writable(() =>
        harness.commit(async (tx) => {
          (await tx.doc(SessionMetadataDoc)).name = name;
        }, context),
      );
      emit({ type: 'session_info_changed', name });
    },
    async setGroups(input) {
      mainOnly();
      const groups = [...input];
      await writable(() =>
        harness.commit(async (tx) => {
          (await tx.doc(SessionMetadataDoc)).groups = [...groups];
          await persist?.({ groups });
        }, context),
      );
      emit({ type: SESSION_GROUPS_CHANGED_FRAME, groups: [...groups] });
    },
    async setAssistant({ bot: input, expectedRevision }) {
      mainOnly();
      const bot = input === null ? null : { ...input };
      let outcome: { ok: boolean; revision: number } = { ok: false, revision: 0 };
      await writable(() =>
        harness.commit(async (tx) => {
          const metadata = await tx.doc(SessionMetadataDoc);
          const revision = typeof metadata.botRevision === 'number' ? metadata.botRevision : 0;
          if (revision !== expectedRevision) {
            outcome = { ok: false, revision };
            return;
          }
          metadata.bot = bot === null ? null : { ...bot };
          metadata.botRevision = revision + 1;
          await persist?.({ bot, botRevision: revision + 1 });
          outcome = { ok: true, revision: revision + 1 };
        }, context),
      );
      if (outcome.ok) emit({ type: SESSION_ASSISTANT_CHANGED_FRAME, bot, revision: outcome.revision });
      return outcome.ok ? { ok: true, revision: outcome.revision } : { ok: false, revision: outcome.revision };
    },
    readSessionMetadata: async () => ({ ...(await harness.snapshot(SessionMetadataDoc, context)) }),
    async updateSessionMetadata(patch) {
      await harness.commit(async (tx) => {
        Object.assign(await tx.doc(SessionMetadataDoc), structuredClone(patch));
      }, context);
    },
    readSessionIdentity: async () => ({ ...(await harness.snapshot(SessionIdentityDoc, context)) }),
    async readAgentSelection() {
      const agent = await conversation().agent(context);
      return {
        ...(agent.model ? { model: { provider: agent.model.provider, id: agent.model.modelId } } : {}),
        thinkingLevel: agent.thinkingLevel,
      };
    },
    latestNativeCompaction: async () => {
      const entry = await harness.commit((tx) => tx.latestHeadMarker(conversation().id), context);
      return entry?.kind === 'pi.compaction' ? { marker: Number(entry.id), start: Number(entry.head) } : undefined;
    },
    hasHeadMarker: async () => Boolean(await harness.commit((tx) => tx.latestHeadMarker(conversation().id), context)),
    abandonChildRun: (runId) => abandonSubagent(harness, runId, context),
  };
}
