import type { PoApprovalFailureCode } from '@agimon-ai/po-core/approval';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';

import { ApprovalRequestError } from '../../../dataTypes/approvalRootErrors';
import {
  approvalGlobalDecideMethod,
  approvalGlobalDismissMethod,
  approvalGlobalEvidenceMethod,
  approvalSnapshotMethod,
} from '../../../schemas/approvalMethods';
import type { ApprovalRoot } from '../../../services/approvalRoot/type';
import { projectApprovalCard } from '../../../services/approvalSession/projectCard';

const PAGE_SIZE = 50;
const UNAVAILABLE = 'Approvals are not available on this host.';

type QueueSource = ApprovalRoot | undefined | (() => ApprovalRoot | undefined);
const current = (source: QueueSource) => (typeof source === 'function' ? source() : source);

function failure(root: ApprovalRoot | undefined, sessionId: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code: PoApprovalFailureCode | undefined =
    error instanceof ApprovalRequestError ? error.code : message === UNAVAILABLE ? 'unavailable' : undefined;
  return {
    ok: false as const,
    message: root?.displayText?.(sessionId, message) ?? message,
    ...(code === undefined ? {} : { code }),
  };
}

type RelayEligibility = (sessionId: string) => boolean;
function eligible(
  record: { sessionId: string; description: { ownerOnly?: boolean }; sessionGone?: boolean },
  permits?: RelayEligibility,
) {
  return !permits || (!record.sessionGone && !record.description.ownerOnly && permits(record.sessionId));
}

/** Restrict the source before paging so offsets cannot reveal excluded approvals. */
export function createApprovalSnapshotMethod(source: QueueSource) {
  return defineServerMethod(approvalSnapshotMethod, async (input, caller) => {
    const detail = 'sessionId' in input ? input : undefined;
    const offset = 'offset' in input ? input.offset : 0;
    const permitted = () =>
      !caller.signal?.aborted &&
      (!detail ||
        (!!caller.connectionId &&
          caller.actor?.kind === 'host' &&
          caller.hostOwner === true &&
          !caller.accountRelayApproval));
    if (!permitted()) return { cards: [], nextOffset: null };
    const root = current(source);
    const page = (await root?.open(detail?.sessionId)) ?? [];
    if (!permitted()) return { cards: [], nextOffset: null };
    const owner = !caller.accountRelayApproval && (caller.hostOwner === true || caller.actor?.kind === 'host');
    const records = page.filter((record) =>
      detail
        ? record.sessionId === detail.sessionId &&
          record.id === detail.id &&
          record.revision === detail.expectedRevision
        : eligible(record, caller.accountRelayApproval?.bind(caller)),
    );
    const cards = records.slice(offset, offset + PAGE_SIZE).map((record) => ({
      sessionId: record.sessionId,
      id: record.id,
      toolCallId: record.toolCallId,
      operation: record.operation,
      requirement: record.requirement,
      title: record.description.title,
      ...(record.description.source === undefined ? {} : { source: record.description.source }),
      summary: record.description.summary ?? '',
      ...(record.description.details === undefined
        ? {}
        : { details: record.description.details.map((detail) => ({ ...detail })) }),
      ...(record.description.content === undefined ? {} : { content: record.description.content }),
      ...(record.description.artifacts === undefined
        ? {}
        : { artifacts: record.description.artifacts.map((artifact) => ({ ...artifact })) }),
      ...(record.description.report === undefined ? {} : { report: { ...record.description.report } }),
      ...(record.description.artifactFolder === undefined ? {} : { artifactFolder: record.description.artifactFolder }),
      ...(record.description.ownerOnly === true ? { ownerOnly: true as const } : {}),
      ...(record.description.verifyDevice === true ? { verifyDevice: true as const } : {}),
      revision: record.revision,
      state: record.state,
      ...(record.sessionGone === true ? { sessionGone: true as const } : {}),
      ...(record.sessionName === undefined ? {} : { sessionName: record.sessionName.slice(0, 200) }),
      ...(record.workspaceName === undefined ? {} : { workspaceName: record.workspaceName.slice(0, 200) }),
      ...(record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId.slice(0, 200) }),
      ...(record.reason === undefined
        ? {}
        : { reason: root?.displayText?.(record.sessionId, record.reason) ?? record.reason }),
      ...(record.artifactPins?.length ? { pinnedEvidenceCount: record.artifactPins.length } : {}),
      ...(record.artifactPins?.length
        ? {
            pinnedArtifacts: record.artifactPins.map((pin, pinIndex) => ({
              approvalId: record.id,
              revision: record.revision,
              pinIndex,
              sha256: pin.sha256,
              sizeBytes: pin.sizeBytes,
              label: pin.label,
              path: pin.path,
              ...(pin.role === undefined ? {} : { role: pin.role }),
              ...(pin.origin === undefined ? {} : { origin: pin.origin }),
              ...(pin.folderPath === undefined ? {} : { folderPath: pin.folderPath }),
            })),
          }
        : {}),
    }));
    return {
      cards: cards.map((card) => projectApprovalCard(card, card.sessionId, owner, false)),
      nextOffset: offset + PAGE_SIZE < records.length ? offset + PAGE_SIZE : null,
    };
  });
}

async function answer(
  root: ApprovalRoot | undefined,
  sessionId: string,
  id: string,
  permits: RelayEligibility | undefined,
  work: (root: ApprovalRoot) => Promise<unknown>,
) {
  try {
    if (root === undefined) throw new Error(UNAVAILABLE);
    if (
      (permits && !permits(sessionId)) ||
      !(await root.open(sessionId)).some((record) => record.id === id && eligible(record, permits))
    )
      throw new ApprovalRequestError({ message: 'This approval is no longer here.', status: 404, code: 'gone' });
    await work(root);
    return { ok: true as const };
  } catch (error) {
    return failure(root, sessionId, error);
  }
}

export function createApprovalGlobalDecideMethod(source: QueueSource) {
  return defineServerMethod(
    approvalGlobalDecideMethod,
    async ({ sessionId, id, revision, decision, feedback, liveReviewId }, caller) => {
      if (decision === 'revokeReview') {
        const queue = current(source);
        try {
          if (!queue) throw new Error(UNAVAILABLE);
          await queue.revokeReviewReceipt(sessionId, id, revision, {
            hostOwner: !caller.accountRelayApproval && caller.hostOwner === true,
            channel: caller.interactiveChannel,
            signal: caller.signal,
          });
          return { ok: true as const };
        } catch (error) {
          return failure(queue, sessionId, error);
        }
      }
      return answer(current(source), sessionId, id, caller.accountRelayApproval?.bind(caller), (queue) =>
        queue.decide(id, revision, decision, feedback, {
          hostOwner: !caller.accountRelayApproval && caller.hostOwner === true,
          ...(caller.accountRelayApproval
            ? { recheck: async (id: string) => caller.accountRelayApproval?.(id) === true, scopedRelay: true }
            : {}),
          channel: caller.interactiveChannel,
          ...(caller.connectionId ? { connectionId: caller.connectionId } : {}),
          ...(caller.signal ? { signal: caller.signal } : {}),
          ...(liveReviewId ? { liveReviewId } : {}),
          ...(caller.actor === undefined ? {} : { actor: caller.actor }),
        }),
      );
    },
  );
}

export function createApprovalGlobalDismissMethod(source: QueueSource) {
  return defineServerMethod(approvalGlobalDismissMethod, ({ sessionId, id, revision }, caller) =>
    answer(current(source), sessionId, id, caller.accountRelayApproval?.bind(caller), (queue) =>
      queue.dismiss(id, revision),
    ),
  );
}

export function createApprovalGlobalEvidenceMethod(source: QueueSource) {
  return defineServerMethod(
    approvalGlobalEvidenceMethod,
    async ({ sessionId, approvalId, revision, pinIndex, full }, caller) => {
      const root = current(source);
      try {
        if (root === undefined) throw new Error(UNAVAILABLE);
        const permits = caller.accountRelayApproval?.bind(caller);
        if (
          permits &&
          (!permits(sessionId) ||
            !(await root.open(sessionId)).some((record) => record.id === approvalId && eligible(record, permits)))
        )
          throw new ApprovalRequestError({ message: 'This approval is no longer here.', status: 404, code: 'gone' });
        const context = {
          hostOwner: !caller.accountRelayApproval && caller.hostOwner === true,
          ...(caller.accountRelayApproval
            ? { recheck: async (id: string) => caller.accountRelayApproval?.(id) === true, scopedRelay: true }
            : {}),
          ...(caller.actor === undefined ? {} : { actor: caller.actor }),
        };
        const preview =
          full === true
            ? await root.readPinnedEvidence(sessionId, approvalId, revision, pinIndex, context, true)
            : await root.readPinnedEvidence(sessionId, approvalId, revision, pinIndex, context);
        if (permits && !permits(sessionId))
          throw new ApprovalRequestError({ message: 'This approval is no longer here.', status: 404, code: 'gone' });
        return { ok: true as const, ...preview };
      } catch (error) {
        return failure(root, sessionId, error);
      }
    },
  );
}
