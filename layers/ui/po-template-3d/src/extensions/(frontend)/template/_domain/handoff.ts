export interface Destination {
  sessionId: string;
  workspaceId: string | null;
  attach: string;
  canInteract: boolean;
  dormant?: boolean;
}
export function eligible(session: Destination, workspaceId: string) {
  return (
    session.workspaceId === workspaceId && session.canInteract && session.attach === 'attached' && !session.dormant
  );
}
interface Request {
  requestId: string;
  workspaceId: string;
  targetSessionId: string;
  prompt: string;
  deadline: number;
}
export type Handoff =
  | { phase: 'idle'; lastRequestId?: string }
  | (Request & ({ phase: 'pending' | 'refused' } | { phase: 'appending'; before: string }));
export type HandoffAction =
  | { type: 'start'; destination: Destination; workspaceId: string; prompt: string; requestId: string; now: number }
  | {
      type: 'check';
      requestId: string;
      now: number;
      workspaceId: string | null;
      destination: Destination | null;
      activeId: string | null;
      tabOwnerId?: string | null;
      draft: string;
    }
  | { type: 'cancel'; requestId: string }
  | { type: 'verify'; requestId: string; draft: string };

// Owner-scoped. Navigate and append only on entry to pending and appending respectively.
export function advanceHandoff(state: Handoff, action: HandoffAction): Handoff {
  if (action.type === 'start') {
    if (
      state.phase === 'pending' ||
      state.phase === 'appending' ||
      !action.prompt.trim() ||
      !eligible(action.destination, action.workspaceId)
    )
      return state;
    if ((state.phase === 'idle' ? state.lastRequestId : state.requestId) === action.requestId) return state;
    return {
      phase: 'pending',
      requestId: action.requestId,
      prompt: action.prompt,
      targetSessionId: action.destination.sessionId,
      workspaceId: action.workspaceId,
      deadline: action.now + 4000,
    };
  }
  if (state.phase === 'idle' || state.requestId !== action.requestId) return state;
  if (state.phase === 'appending' && action.type === 'verify') {
    const separator = !state.before || /\s$/u.test(state.before) ? '' : ' ';
    if (action.draft === state.before + separator + state.prompt.trim())
      return { phase: 'idle', lastRequestId: state.requestId };
    const { before: _, ...request } = state;
    return { ...request, phase: 'refused' };
  }
  if (state.phase !== 'pending' || action.type === 'verify') return state;
  if (
    action.type === 'cancel' ||
    action.now >= state.deadline ||
    action.workspaceId !== state.workspaceId ||
    action.destination?.sessionId !== state.targetSessionId ||
    !eligible(action.destination, state.workspaceId)
  )
    return { ...state, phase: 'refused' };
  if (action.activeId !== state.targetSessionId || (action.tabOwnerId ?? action.activeId) !== state.targetSessionId)
    return state;
  return { ...state, phase: 'appending', before: action.draft };
}
