import type { WebTaskStatus } from '../../../../../../types/webTasks';

/**
 * The tone a task status reads in, named by theme token so web and native agree.
 * Jade (`green`) is Po working; finished work goes quiet; red is a real failure.
 */
export type TaskStatusTone = 'muted' | 'neutral' | 'green' | 'red';
export type DelegationAvatarState = 'running' | 'waiting' | 'done' | 'failed';

export const TASK_STATUS_TONE: Readonly<Record<WebTaskStatus, TaskStatusTone>> = {
  pending: 'muted',
  in_progress: 'green',
  completed: 'neutral',
  failed: 'red',
};

/** Maps a delegation lifecycle state to the AgentAvatar corner dot state. */
export function delegationAvatarState(state: string | undefined): DelegationAvatarState | undefined {
  if (state === 'running') return 'running';
  if (state === 'requested') return 'waiting';
  if (state === 'completed' || state === 'cancelled') return 'done';
  if (state === 'failed') return 'failed';
  return undefined;
}
