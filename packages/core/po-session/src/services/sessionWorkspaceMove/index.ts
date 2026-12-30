import { createSession } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { COORDINATOR_SESSION_PROVENANCE, WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { SessionIdentityDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { readSavedExecution } from '@agimon-ai/po-persist/history';

import type { SessionWorkspaceMoveOptions } from './type';

/** Move only the conversation's ownership, never the checkout or its working files. */
export async function moveSessionWorkspace(
  options: SessionWorkspaceMoveOptions,
  sessionId: string,
  workspaceId: string,
): Promise<void> {
  const { hub, records, sessions } = options;
  const record = records.list().find((entry) => entry.sessionId === sessionId);
  if (record === undefined) throw new Error('The session has no saved record.');
  const source = hub.workspaces().find((workspace) => workspace.id === record.workspaceId);
  const destination = hub.workspaces().find((workspace) => workspace.id === workspaceId);
  if (
    source === undefined ||
    source.available === false ||
    destination === undefined ||
    destination.available === false
  )
    throw new Error('The session workspace is unavailable.');
  // ponytail: shared host storage only. Container moves need an explicit cross-storage handoff first.
  if (source.sandbox !== undefined || destination.sandbox !== undefined || destination.kind === 'session')
    throw new Error('Choose a non-container workspace on this computer.');
  if (source.id === destination.id) return;
  const live = hub.session(sessionId);
  if (live !== undefined && live.workspaceId !== record.workspaceId) throw new Error('Session ownership changed.');
  const provenance = live?.sessionProvenance ?? record.sessionProvenance;
  const parentSessionId = live?.parentSessionId ?? record.parentSessionId;
  const related = [...records.list(), ...hub.snapshot().map((session) => ({ ...session, sessionId: session.id }))];
  // Parent links authorize driving children, so moving one end must not silently grant cross-workspace access.
  if (parentSessionId !== undefined || related.some((entry) => entry.parentSessionId === sessionId))
    throw new Error('Sessions with parent or child sessions cannot move between workspaces.');
  if (provenance === WORKFLOW_STEP_SESSION_PROVENANCE) throw new Error('Workflow step sessions cannot be moved.');
  if (
    provenance === COORDINATOR_SESSION_PROVENANCE &&
    related.some(
      (entry) =>
        entry.sessionId !== sessionId &&
        entry.workspaceId === workspaceId &&
        entry.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
    )
  )
    throw new Error('The destination already has a coordinator. Make this a regular session before moving it.');
  await options.validateDestination(destination);
  const reader = createSession(await sessions.openReadOnly(sessionId, context));
  const ownership = await (async () => {
    try {
      const identity = await reader.snapshot(SessionIdentityDoc, context);
      const metadata = await reader.snapshot(SessionMetadataDoc, context);
      if (identity?.id !== sessionId || metadata === undefined) throw new Error('Saved session identity mismatch.');
      const execution = readSavedExecution(metadata.execution, metadata.workspaceRoot);
      if (execution?.workspaceId !== source.id || execution.groupingRoot !== source.root)
        throw new Error('Saved session does not belong to this workspace.');
      return { workspaceRoot: metadata.workspaceRoot, execution: metadata.execution };
    } finally {
      await reader.close(context);
    }
  })();
  // Recheck after validation and the read-only snapshot, without yielding before unregistering the runtime.
  if ((hub.session(sessionId)?.phase ?? 'idle') !== 'idle')
    throw new Error('Stop the current run before moving this session.');
  await hub.closeSession(sessionId, { keepDormant: true });
  try {
    await options.open(
      { ...record, cwd: destination.root, repoRoot: destination.root, workspaceId, groupingRoot: destination.root },
      destination,
    );
  } catch (error) {
    // Destination startup can rewrite durable ownership before another startup step fails.
    // Finish releasing its writer before restoring the source journal and its recovery record.
    try {
      await hub.closeSession(sessionId, { keepDormant: true });
      if (!(await records.add(record))) throw new Error('The source session could not be durably restored.');
      const writer = await sessions.open({ sessionId, existing: true }, context);
      try {
        await writer.assertWritable();
        await createSession(writer.storage).commit(async (tx) => {
          Object.assign(await tx.doc(SessionMetadataDoc), ownership);
        }, context);
      } finally {
        await writer.release(context);
      }
      if (live !== undefined) await options.open(record, source);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], 'The move failed and the source session needs to be reopened.');
    }
    throw error instanceof Error ? error : new Error('The session move failed.', { cause: error });
  }
}
