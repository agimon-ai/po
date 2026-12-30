import type { PoTaskRecoveryService } from '@agimon-ai/po-core/hubChannel';

import { resolveSessionKey, resolveStorePath } from '../paths';
import { TaskStore } from '../taskStore';
import type { TaskRecoveryInput } from './type';

/** Reopen the owner's durable graph per check. Never retain a session service or a cached graph. */
export function taskRecovery({ sessions, path, fileSystem, homeDirectory }: TaskRecoveryInput): PoTaskRecoveryService {
  async function check(
    { authorityPartition, workspaceId, sessionId, taskId }: Parameters<PoTaskRecoveryService['exists']>[0],
    mode: 'exists' | 'ready',
  ) {
    if (
      !fileSystem ||
      !workspaceId ||
      !sessionId ||
      !Number.isSafeInteger(taskId) ||
      taskId < 1 ||
      authorityPartition !== JSON.stringify([workspaceId, sessionId])
    )
      return false;
    function livePath() {
      if (!sessions?.isLive(sessionId)) return;
      const owner = sessions.scopes?.().find((row) => row.sessionId === sessionId && row.workspaceId === workspaceId);
      if (!owner?.environment) return;
      const env = homeDirectory ? { ...owner.environment, HOME: homeDirectory } : owner.environment;
      return resolveStorePath(path, owner.cwd, env, resolveSessionKey(sessionId, env));
    }
    try {
      const storePath = livePath();
      if (!storePath) return false;
      const store = new TaskStore({ path, storePath, fileSystem });
      try {
        const { tasks } = await store.readFresh(fileSystem);
        if (livePath() !== storePath) return false;
        const byId = new Map(tasks.map((task) => [task.id, task]));
        const task = byId.get(taskId);
        if (mode === 'exists') return !!task && ['pending', 'in_progress', 'failed', 'completed'].includes(task.status);
        if (!task || (task.status !== 'pending' && task.status !== 'in_progress')) return false;
        return (
          task.blockedBy === undefined ||
          (Array.isArray(task.blockedBy) &&
            task.blockedBy.every((id) => Number.isSafeInteger(id) && id > 0 && byId.get(id)?.status === 'completed'))
        );
      } finally {
        store.dispose();
      }
    } catch {
      // Missing or unreadable owner data cannot authorize a resume.
      return false;
    }
  }
  return { exists: (task) => check(task, 'exists'), prerequisitesMet: (task) => check(task, 'ready') };
}
