import { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/approval';
import type { PoApprovalExecutor, PoApprovalOperation, PoApprovalPrompt } from '@agimon-ai/po-core/approval';
import { formatMessage } from '@agimon-ai/po-core/locale';

import { ApprovalRequestError } from '../../dataTypes/approvalRootErrors';
import { waitsForDecision } from '../approvalRoot';
import type { ApprovalSessionBinding } from '../approvalRoot/type';
import type { ApprovalRecord } from '../approvalStore/type';
import type { ApprovalSession, ApprovalSessionOptions } from './type';

const OUTCOME_MESSAGE_TYPE = 'approval-outcome';
/** Asked for by the Fast computer use switch, which shows the outcome itself. Telling the agent would start a run. */
const SWITCH_OPERATION = 'computer_fast_request';

/** Localize only Po-owned presentation; persisted reasons and agent outcomes keep their original text. */
export function approvalDisplayText(message: string, t: NonNullable<ApprovalSessionOptions['translate']>): string {
  switch (message) {
    case 'This approval is no longer here.':
      return t('approval.error.gone', 'This approval is no longer here.');
    case 'Feedback can only come with a denial.':
      return t('approval.error.denialFeedback', 'Feedback can only come with a denial.');
    case `Feedback is too long. Keep it under ${PO_APPROVAL_TEXT_LIMITS.feedback} characters.`:
      return t('approval.error.feedbackLength', 'Feedback is too long. Keep it under {limit} characters.', {
        limit: String(PO_APPROVAL_TEXT_LIMITS.feedback),
      });
    case 'Only the owner of this host can decide this approval.':
      return t('approval.error.ownerOnly', 'Only the owner of this host can decide this approval.');
    case 'This approval needs a device check. Update this app, or approve it on the computer.':
      return t(
        'approval.error.verifyDevice',
        'This approval needs a device check. Update this app, or approve it on the computer.',
      );
    case 'This approval already changed. Its card shows where it is now.':
      return t('approval.error.changed', 'This approval already changed. Its card shows where it is now.');
    case 'Only a call whose session is gone can be dismissed.':
      return t('approval.error.dismissLive', 'Only a call whose session is gone can be dismissed.');
    case 'Approvals are not available on this host.':
      return t('approval.error.hostUnavailable', 'Approvals are not available on this host.');
    case 'Approvals are not kept in this session.':
      return t('approval.error.sessionUnavailable', 'Approvals are not kept in this session.');
    case 'The workflow run ended before this could run.':
      return t('approval.reason.workflowEnded', 'The workflow run ended before this could run.');
    case 'Waiting for the session to finish opening.':
      return t('approval.reason.opening', 'Waiting for the session to finish opening.');
    case 'The session is gone, so this cannot run. Dismiss it to clear it.':
      return t('approval.reason.sessionGone', 'The session is gone, so this cannot run. Dismiss it to clear it.');
    case 'The session is paused. It runs once the session opens again.':
      return t('approval.reason.paused', 'The session is paused. It runs once the session opens again.');
    case 'Po stopped while this was running. It may have partly run, and it was not retried.':
      return t(
        'approval.reason.interrupted',
        'Po stopped while this was running. It may have partly run, and it was not retried.',
      );
    default:
      return message;
  }
}

function prompt(record: ApprovalRecord): PoApprovalPrompt {
  const { source, title, summary, details, content, artifacts, report, artifactFolder, ownerOnly, verifyDevice } =
    record.description;
  return {
    id: record.id,
    toolCallId: record.toolCallId,
    operation: record.operation,
    requirement: record.requirement,
    ...(source === undefined ? {} : { source }),
    title,
    summary,
    ...(details === undefined ? {} : { details }),
    ...(content === undefined ? {} : { content }),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(report === undefined ? {} : { report }),
    ...(artifactFolder === undefined ? {} : { artifactFolder }),
    ...(ownerOnly === true ? { ownerOnly: true } : {}),
    ...(verifyDevice === true ? { verifyDevice: true } : {}),
    revision: record.revision,
  };
}

/** One session's view of the global queue: it submits only its own calls and runs only its own approved ones. */
export function createApprovalSession(options: ApprovalSessionOptions): ApprovalSession {
  const { root, sessionId, session, continuation, folders } = options;
  const t =
    options.translate ??
    ((_key: string, fallback: string, vars?: Readonly<Record<string, string>>) => formatMessage(fallback, vars));
  const executors = new Map<PoApprovalOperation['kind'], PoApprovalExecutor>();
  const controller = new AbortController();
  let detach: (() => void) | undefined;
  let disposed = false;

  const { participation } = options;
  let unbindDecision: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let epoch = 0;
  const current = (generation: number) =>
    !disposed &&
    !session?.admissionSignal?.aborted &&
    session?.admissionReady !== false &&
    generation === epoch &&
    (participation?.isEnabled() ?? true);
  const allowed = async (record: ApprovalRecord, stage: 'execute' | 'continue'): Promise<boolean> => {
    if (participation === undefined) return current(epoch);
    const generation = epoch;
    if (!current(generation)) return false;
    try {
      const authorized = await participation.canResume({
        approvalId: record.id,
        decidedBy: record.decidedBy,
        ownerOnly: record.description.ownerOnly === true,
        stage,
      });
      return authorized && current(generation);
    } catch (error) {
      options.onError?.('authorization', error);
      return false;
    }
  };
  const binding: ApprovalSessionBinding = {
    canExecute: (record) => allowed(record, 'execute'),
    ready: (kind) => kind !== 'escalation' && kind !== 'review' && executors.has(kind),
    async run(record, signal, held) {
      const generation = epoch;
      if (!current(generation)) return held;
      if (record.operation.kind === 'review') throw new Error('Review decisions cannot execute tools.');
      if (record.operation.kind === 'escalation') {
        throw new Error('Decision-only escalations never execute tools.');
      }
      const executor = executors.get(record.operation.kind);
      if (executor === undefined) throw new Error(`No executor registered for '${record.operation.kind}'.`);
      if (continuation !== undefined) await continuation.verify(record.id);
      if (!current(generation) || !(await allowed(record, 'execute')) || !current(generation)) return held;
      return executor(
        {
          approvalId: record.id,
          operation: record.operation,
          input: record.input,
          ...(record.artifactPins ? { pinnedSnapshots: record.artifactPins } : {}),
          ...(record.argumentFormat === undefined ? {} : { argumentFormat: record.argumentFormat }),
          ...(record.environmentBinding ? { environmentBinding: record.environmentBinding } : {}),
        },
        signal,
      );
    },
    async deliver(record, text) {
      const generation = epoch;
      if (!current(generation)) return 'held';
      if (continuation !== undefined) {
        const recheck = async () => current(generation) && (await allowed(record, 'continue')) && current(generation);
        if (!(await recheck()) || !current(generation)) return 'held';
        await continuation.deliver(record.id, record.state, text, recheck);
        return;
      }
      if (record.operation.kind === 'tool' && record.operation.name === SWITCH_OPERATION) {
        outcomeToFolder(record);
        return undefined;
      }
      if (session?.admitMessage === undefined) throw new Error('Session message admission is unavailable.');
      // A stopped or paused session keeps the decision as held input; it must not steer into a run Stop ended.
      const hold = await session.lifecycle?.holdState().catch(() => undefined);
      const held = hold !== undefined && (hold.stopped || hold.paused || hold.switchGate);
      if (!current(generation) || !(await allowed(record, 'continue')) || !current(generation)) return 'held';
      await session.admitMessage(
        {
          type: OUTCOME_MESSAGE_TYPE,
          text,
          details: { approvalId: record.id, state: record.state },
        },
        // A yielded turn may still be ending; followUp starts one fresh turn after it instead of steering into it.
        held || waitsForDecision(record) ? 'followUp' : 'steer',
        `approval:${record.id}:${record.state}`,
      );
      outcomeToFolder(record);
      return undefined;
    },
    signal: controller.signal,
    displayText: (msg) => approvalDisplayText(msg, t),
  };

  const folderError = (error: unknown): void => {
    try {
      options.onError?.('folder', error);
    } catch {
      // A folder is a convenience copy; its errors never block approvals.
    }
  };

  /** Writes the folder, copies report and assistant pins, then records the folder name only after the write succeeded. */
  const materialize = async (record: ApprovalRecord): Promise<string | undefined> => {
    if (folders === undefined || record.description.ownerOnly === true) return undefined;
    const folder = await folders.ensure(record);
    if (folder === undefined) return undefined;
    if (root.readPinBytes !== undefined) {
      const read = root.readPinBytes.bind(root);
      await folders.syncPins(record, folder, (pinIndex) => read(sessionId, record.id, pinIndex));
    }
    if (record.description.artifactFolder !== folder) await root.markArtifactFolder?.(sessionId, record.id, folder);
    return folder;
  };

  const outcomeToFolder = (record: ApprovalRecord): void => {
    if (folders === undefined || record.description.artifactFolder === undefined) return;
    void folders.recordOutcome(record).catch(folderError);
  };

  const notifyPending = (source: string | undefined, id: string): void => {
    if (options.notify === undefined) return;
    const { notify, onError } = options;
    // A lost notice never blocks the ask; the Activity card is the record. The notice reaches push services
    // and the lock screen, so it names only the allowlisted feature source or a generic fallback, never a private title.
    try {
      void Promise.resolve(
        notify({
          title: t('approval.notice.title', 'Approval needed'),
          body:
            source === undefined
              ? t('approval.notice.genericBody', 'Action waiting for your approval')
              : t('approval.notice.body', '{source} request', { source }),
          localization: {
            title: { key: 'approval.notice.title', fallback: 'Approval needed' },
            body:
              source === undefined
                ? { key: 'approval.notice.genericBody', fallback: 'Action waiting for your approval' }
                : { key: 'approval.notice.body', fallback: '{source} request', vars: { source } },
          },
          level: 'warning',
          attention: true,
          ref: { kind: 'approval', id },
        }),
      ).catch((error: unknown) => {
        onError('notify', error);
      });
    } catch (error) {
      // Lost notification never blocks approval submission, but still reports through onError.
      onError('notify', error);
    }
  };

  const onChanged = (listener: () => void) =>
    root.onChanged((changed) => {
      if (changed === sessionId) listener();
    });

  return {
    start() {
      if (disposed || detach !== undefined) return;
      unbindDecision = participation?.bindDecision?.(sessionId, (id, revision, decision, context) =>
        this.decide(id, revision, decision, undefined, context),
      );
      detach = root.attach(sessionId, binding);
      unsubscribe = participation?.onChange(() => {
        epoch++;
        if (!disposed && participation.isEnabled()) {
          void root.drain(sessionId).catch((error: unknown) => options.onError?.('resume', error));
        }
      });
    },
    service: {
      async reviewLive(request) {
        if (disposed) return;
        return root.reviewLive?.(sessionId, {
          ...request,
          read: (input) => (disposed ? undefined : request.read(input)),
        });
      },
      async withdraw(id) {
        return (await root.withdraw(sessionId, id)) !== undefined;
      },
      onChanged,
      ...(root.expireHookGrantsByApprovalIds
        ? { expireHookGrantsByApprovalIds: (ids) => root.expireHookGrantsByApprovalIds!(sessionId, ids) }
        : {}),
      ...(root.markLiveSettlementDelivered
        ? { markLiveSettlementDelivered: (id) => root.markLiveSettlementDelivered!(sessionId, id) }
        : {}),
      lookupReviewReceipt: (binding) => root.lookupReviewReceipt(sessionId, binding),
      async requestReviewDecision(input) {
        const result = await root.requestReviewDecision(sessionId, input);
        if (!result.deduplicated) notifyPending(input.description.source, result.id);
        return result;
      },
      async submit(request) {
        if (request.sessionId !== sessionId) throw new Error('Approval requests belong to their own session.');
        const submitted = await root.submit(request);
        notifyPending(request.description.source, submitted.id);
        if (folders !== undefined && request.description.report !== undefined) {
          try {
            const record = await root.getRecordForSession?.(sessionId, submitted.id);
            if (record !== undefined) await materialize(record);
          } catch (error) {
            folderError(error);
          }
        }
        return submitted;
      },
      blocksAutomaticResume: () => root.blocksAutomaticResume(sessionId),
      registerExecutor(kind, executor) {
        executors.set(kind, executor);
        if (detach !== undefined) void root.drain(sessionId);
        return () => {
          if (executors.get(kind) === executor) executors.delete(kind);
        };
      },
      ...(root.listDecisions
        ? {
            listDecisions: (filter) => root.listDecisions!(sessionId, filter),
            decisionStatus: async (approvalId) => (await root.listDecisions!(sessionId, { approvalId }))[0],
          }
        : {}),
      ...(root.readPinBytes
        ? {
            readPinnedArtifact: async (approvalId, pinIndex) =>
              (await root.readPinBytes!(sessionId, approvalId, pinIndex))?.slice(),
          }
        : {}),
      ...(root.grantDecisionStatus
        ? {
            grantDecisionStatus: (approvalId) => root.grantDecisionStatus!(sessionId, approvalId),
          }
        : {}),
      ...(root.mintHookGrant
        ? {
            async mintHookGrant(grant) {
              if (grant.sessionId !== sessionId) throw new Error('Hook grants belong to their own session.');
              await root.mintHookGrant!(grant);
            },
          }
        : {}),
      ...(root.checkHookGrants
        ? {
            async checkHookGrants(keys, options) {
              if (keys.some((key) => key.sessionId !== sessionId)) {
                throw new Error('Hook grants belong to their own session.');
              }
              return root.checkHookGrants!(keys, options);
            },
          }
        : {}),
      ...(root.commitHookGrants
        ? {
            async commitHookGrants(keys, options) {
              if (keys.some((key) => key.sessionId !== sessionId)) {
                throw new Error('Hook grants belong to their own session.');
              }
              return root.commitHookGrants!(keys, options);
            },
          }
        : {}),
    },
    async voiceCurrent() {
      // Tool approvals are app-only; Voice never exposes an answerable approval prompt.
      return undefined;
    },
    async voiceAnswer() {
      // Tool approvals are app-only; Voice never decides pending approvals.
      return false;
    },
    withdraw: (id) => root.withdraw(sessionId, id),
    async attachEvidence(input) {
      const record = await root.attachEvidence(sessionId, input);
      const added = input as { artifacts?: readonly unknown[]; report?: unknown };
      if (folders === undefined || ((added.artifacts?.length ?? 0) === 0 && added.report === undefined)) return record;
      try {
        const folder = await materialize(record);
        if (folder === undefined) return record;
        return (await root.getRecordForSession?.(sessionId, record.id)) ?? record;
      } catch (error) {
        folderError(error);
        return record;
      }
    },
    async folder(id) {
      const record = await root.getRecordForSession?.(sessionId, id);
      if (record === undefined)
        throw new ApprovalRequestError({
          message: t('approval.error.gone', 'This approval is no longer here.'),
          status: 404,
          code: 'gone',
        });
      if (record.description.ownerOnly === true)
        throw new ApprovalRequestError({
          message: 'This approval stays with the host owner, so it has no artifact folder.',
          status: 403,
        });
      if (record.state !== 'pending')
        throw new ApprovalRequestError({
          message: 'A folder can only be made while the approval is waiting for the person.',
        });
      const folder = await materialize(record);
      if (folder === undefined)
        throw new ApprovalRequestError({
          message: 'Approval folders are not available in this session.',
          status: 409,
          code: 'unavailable',
        });
      return folder;
    },
    async escalate(input) {
      const result = await root.escalate({ ...input, sessionId });
      if (!result.deduplicated) {
        notifyPending('Escalation', result.id);
      }
      return result;
    },
    async cards() {
      return (await root.open(sessionId)).map((record) => ({
        ...prompt(record),
        sessionId: record.sessionId,
        revision: record.revision,
        state: record.state,
        ...(record.sessionGone === true ? { sessionGone: true as const } : {}),
        ...(record.sessionName === undefined ? {} : { sessionName: record.sessionName.slice(0, 200) }),
        ...(record.workspaceName === undefined ? {} : { workspaceName: record.workspaceName.slice(0, 200) }),
        ...(record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId.slice(0, 200) }),
        ...(record.reason === undefined ? {} : { reason: approvalDisplayText(record.reason, t) }),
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
    },
    onChanged,
    revokeReviewReceipt: (id, revision, context) => root.revokeReviewReceipt(sessionId, id, revision, context),
    async decide(id, revision, decision, feedback, context) {
      const open = await root.open(sessionId);
      if (!open.some((record) => record.id === id)) {
        throw new ApprovalRequestError({
          message: t('approval.error.gone', 'This approval is no longer here.'),
          status: 404,
        });
      }
      try {
        await root.decide(id, revision, decision, feedback, context);
      } catch (error) {
        if (error instanceof ApprovalRequestError)
          throw new ApprovalRequestError({
            message: approvalDisplayText(error.message, t),
            status: error.status,
            code: error.code,
          });
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    },
    async dismiss(id) {
      const open = await root.open(sessionId);
      const record = open.find((entry) => entry.id === id);
      if (record === undefined) {
        throw new ApprovalRequestError({
          message: t('approval.error.gone', 'This approval is no longer here.'),
          status: 404,
        });
      }
      try {
        await root.dismiss(id, record.revision);
      } catch (error) {
        if (error instanceof ApprovalRequestError)
          throw new ApprovalRequestError({
            message: approvalDisplayText(error.message, t),
            status: error.status,
            code: error.code,
          });
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    },
    dispose() {
      disposed = true;
      unbindDecision?.();
      unsubscribe?.();
      controller.abort(new Error('Session approval binding disposed.'));
      detach?.();
      detach = undefined;
      executors.clear();
    },
  };
}
