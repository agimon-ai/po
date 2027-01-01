import type { ApprovalRecord, ApprovalStore } from '../../../services/approvalStore/type';

/** Only the exclusive host queue writes approvals. Never attest a snapshot across an in-flight write. */
export async function createApprovalWaits(store: ApprovalStore, report: (error: unknown) => void) {
  const removed = new Set<string>();
  const snapshot = async () => {
    const sessions = new Map<string, ReturnType<typeof fact>[]>();
    for (const record of await store.list({ states: ['pending'] })) {
      const rows = sessions.get(record.sessionId) ?? [];
      rows.push(fact(record));
      sessions.set(record.sessionId, rows);
    }
    return sessions;
  };
  let pending: Awaited<ReturnType<typeof snapshot>> | undefined = await snapshot();
  let writes = 0;
  let epoch = 0;
  const revisions = new Map<string, { value: string; rows: string }>();
  const change = async <T>(sessionId: string | undefined, write: () => Promise<T>) => {
    ++writes;
    ++epoch;
    try {
      return await write();
    } finally {
      if (sessionId) revisions.delete(sessionId);
      else revisions.clear();
      if (--writes === 0) {
        pending = undefined;
        const generation = epoch;
        try {
          const next = await snapshot();
          if (generation === epoch) pending = next;
        } catch (error) {
          report(error);
        }
      }
    }
  };
  const tracked: ApprovalStore = {
    ...store,
    insert: (...args) => change(args[0].sessionId, () => store.insert(...args)),
    settleReviewDecision: (input) => change(input.record.sessionId, () => store.settleReviewDecision(input)),
    update: (...args) => {
      if (!args[1].includes('pending')) return store.update(...args);
      const session = pending && [...pending].find(([, rows]) => rows.some((row) => row.id === args[0]))?.[0];
      return change(session, () => store.update(...args));
    },
    ...(store.expireHookGrantsByApprovalIds
      ? {
          expireHookGrantsByApprovalIds: (...args) =>
            change(args[0], () => store.expireHookGrantsByApprovalIds!(...args)),
        }
      : {}),
  };
  return {
    store: tracked,
    remove: (id: string) => removed.add(id),
    read(sessionId: string) {
      if (!pending || writes || removed.has(sessionId)) return undefined;
      const rows = pending.get(sessionId) ?? [];
      if (rows.some((row) => row.expiresAt !== undefined && row.expiresAt <= Date.now())) return undefined;
      // A store read can expire a pending escalation even without an explicit queue write.
      const signature = JSON.stringify(rows.map((row) => [row.id, row.revision]));
      const last = revisions.get(sessionId);
      const revision = last?.rows === signature ? last.value : crypto.randomUUID();
      revisions.set(sessionId, { value: revision, rows: signature });
      return {
        revision,
        pendingIds: rows.map((row) => row.id),
        ...(rows.every((row) => row.taskId !== undefined)
          ? { blockedTaskIds: [...new Set(rows.map((row) => String(row.taskId)))] }
          : {}),
        ...(rows.every((row) => row.escalation)
          ? { frozenOperations: rows.map(() => ({ owner: '@agimon-ai/po-approval', name: 'approval.escalate' })) }
          : {}),
      };
    },
  };
}

function fact(record: ApprovalRecord) {
  const escalation =
    record.operation.kind === 'escalation' && record.operation.name === 'approval.escalate' && !record.quarantined;
  const link = escalation ? (record.input as { taskId?: number; expiresAt?: number } | undefined) : undefined;
  const taskId = link?.taskId;
  return {
    id: record.id,
    revision: record.revision,
    escalation,
    expiresAt: link?.expiresAt,
    taskId: taskId !== undefined && Number.isSafeInteger(taskId) && taskId > 0 ? taskId : undefined,
  };
}
