interface AttentionInput {
  sessionId: string;
  activeId: string | null;
  attach: string;
  restarting?: boolean;
  canInteract?: boolean;
  summary: {
    pendingApprovalCount?: number;
    activity?: { tone?: string; attention?: boolean };
    phase: string;
    dormant?: boolean;
    awaitingInput?: boolean;
  };
  contributedCounts?: ReadonlyMap<string, number>;
  dialog?: { method: string; menuClaimed?: boolean; toolClaimed?: boolean } | null;
}
export function classifyAttention(input: AttentionInput) {
  const { summary, attach, dialog } = input;
  const failed = attach === 'refused' || summary.activity?.tone === 'failed';
  const offline = attach === 'offline' || attach === 'detached';
  const groups = new Map<string, number>();
  let focusedDialog = false;
  let residualWaitingCount = 0;
  if (attach !== 'refused' && !input.restarting) {
    for (const [name, count] of input.contributedCounts ?? []) if (count > 0) groups.set(name, count);
    const approvals = Math.max(summary.pendingApprovalCount ?? 0, groups.get('approval') ?? 0);
    if (approvals > 0) groups.set('approval', approvals);
    const focused = input.sessionId === input.activeId;
    focusedDialog = Boolean(
      focused &&
      input.canInteract &&
      dialog &&
      !dialog.toolClaimed &&
      !(dialog.method === 'select' && dialog.menuClaimed),
    );
    if (!summary.dormant) {
      if (!failed && summary.activity?.attention && summary.phase === 'idle') residualWaitingCount++;
      if (!focused && summary.awaitingInput && !groups.has('feedback')) residualWaitingCount++;
    }
  }
  let waiting = Number(focusedDialog) + residualWaitingCount;
  for (const count of groups.values()) waiting += count;
  return { groups, focusedDialog, residualWaitingCount, waiting, failed, offline };
}
export function attentionTotals(cards: readonly ReturnType<typeof classifyAttention>[]) {
  let waiting = 0,
    failed = 0,
    offline = 0;
  for (const card of cards) {
    waiting += card.waiting;
    failed += Number(card.failed);
    offline += Number(card.offline);
  }
  return { waiting, failed, offline };
}
