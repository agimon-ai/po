import type { PoPrivateDocuments } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { STORE_SCHEMA_VERSION, type TaskDocument } from '../../models/task';
import { deriveBlocks, hasDependencyCycle } from '../../models/taskGraph';
import { resolveSessionKey, resolveStorePath } from '../paths';
import type { TaskRecoveryInput } from './type';

/** Read the atomic owner file at each fence check. A session snapshot can lag external writers. */
export function taskWait(
  { sessions, path, homeDirectory }: TaskRecoveryInput,
  files?: Pick<PoPrivateDocuments, 'read'>,
) {
  return {
    read(sessionId: string, roots: readonly string[]) {
      try {
        if (!files || !sessionId || !Array.isArray(roots) || !roots.length || !sessions?.isLive(sessionId)) return;
        const owners = sessions.scopes?.().filter((row) => row.sessionId === sessionId);
        const owner = owners?.[0];
        if (owners?.length !== 1 || !owner?.environment || !owner.workspaceId) return;
        const env = homeDirectory ? { ...owner.environment, HOME: homeDirectory } : owner.environment;
        if (resolveSessionKey(sessionId, env) !== sessionId) return;
        const target = resolveStorePath(path, owner.cwd, env, sessionId);
        const raw = files.read(target);
        if (!raw || !sessions.isLive(sessionId)) return;
        const { version, rev, tasks } = JSON.parse(raw) as TaskDocument;
        if (version !== STORE_SCHEMA_VERSION || !Number.isSafeInteger(rev) || rev < 0 || !Array.isArray(tasks)) return;
        const byId = new Map(tasks.map((task) => [task.id, task]));
        if (byId.size !== tasks.length) return;
        for (const task of tasks) {
          if (
            !Number.isSafeInteger(task.id) ||
            task.id < 1 ||
            !['pending', 'in_progress', 'failed', 'completed', 'deleted'].includes(task.status)
          )
            return;
          if (
            task.blockedBy !== undefined &&
            (!Array.isArray(task.blockedBy) || task.blockedBy.some((id) => !byId.has(id)))
          )
            return;
        }
        if (hasDependencyCycle(byId.keys(), (id) => byId.get(id)?.blockedBy)) return;
        const blocked = new Set<number>();
        for (const root of roots) {
          const id = Number(root);
          const task = byId.get(id);
          if (!task || String(id) !== root || task.status === 'completed' || task.status === 'deleted') return;
          blocked.add(id);
        }
        const downstream = deriveBlocks(tasks);
        for (const id of blocked) for (const next of downstream.get(id) ?? []) blocked.add(next);
        const blockedTaskIds = [...blocked].sort((a, b) => a - b).map(String);
        const eligibleUnblockedTaskIds = tasks
          .filter(
            (task) =>
              !blocked.has(task.id) &&
              (task.status === 'pending' || task.status === 'in_progress') &&
              (!task.delegation || ['completed', 'failed', 'cancelled'].includes(task.delegation.state)) &&
              (!task.outcomeObligations ||
                task.outcomeObligations.every((row) => ['verified', 'cancelled', 'reassigned'].includes(row.state))) &&
              (task.blockedBy ?? []).every((id) => byId.get(id)?.status === 'completed'),
          )
          .map((task) => String(task.id));
        const revision = sha256(JSON.stringify([owner.workspaceId, sessionId, target, rev, tasks, blockedTaskIds]));
        return { revision, blockedTaskIds, eligibleUnblockedTaskIds };
      } catch {
        return undefined;
      }
    },
  };
}
