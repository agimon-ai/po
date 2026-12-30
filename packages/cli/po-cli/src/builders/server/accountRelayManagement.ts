import type { AccountRelayScope } from '@agimon-ai/po-core/protocol';

import type { RelayGrantAccess } from './privateRelayGrant';

interface RelayManagement {
  onNotice(message: string): void;
  grant: RelayGrantAccess;
  verifiedReview(): { account: string; team: string; computer: string } | undefined;
  inventory(): {
    workspaces: readonly { id: string; name?: string }[];
    dormant: readonly { sessionId: string; workspaceId: string; name: string }[];
    live: readonly { id: string; workspaceId?: string; name?: string }[];
  };
  enable(): Promise<boolean>;
  disable(): Promise<void>;
  persist(): Promise<void>;
}

function currentReview(ports: RelayManagement) {
  const identity = ports.verifiedReview();
  if (!identity) return undefined;
  const { workspaces, dormant, live } = ports.inventory();
  const sessions = new Map(dormant.map(({ sessionId, workspaceId, name }) => [sessionId, { workspaceId, name }]));
  // Live membership supersedes saved records after a move.
  for (const { id, workspaceId, name } of live) {
    if (workspaceId) sessions.set(id, { workspaceId, name: name || id });
    else sessions.delete(id);
  }
  const groups = new Map(
    workspaces.map(({ id, name }) => [
      id,
      {
        workspaceId: id,
        name: name || id,
        sessions: [] as { sessionId: string; title: string }[],
      },
    ]),
  );
  for (const [sessionId, { workspaceId, name }] of sessions)
    groups.get(workspaceId)?.sessions.push({ sessionId, title: name || sessionId });
  return { ...identity, workspaces: [...groups.values()] };
}

/** Mounted only inside the local transport control and its CSRF guard. */
export async function manageAccountRelay(request: Request, ports: RelayManagement): Promise<Response> {
  const { grant } = ports;
  const reply = (review?: ReturnType<typeof currentReview>) =>
    Response.json(
      { ...grant.snapshot(), devices: grant.devices(), review },
      { headers: { 'cache-control': 'no-store' } },
    );
  const conflict = () =>
    Response.json({ error: 'Remote access changed. Review the current selection and try again.' }, { status: 409 });
  if (request.method === 'GET') {
    try {
      return reply(currentReview(ports));
    } catch {
      // Inventory failures must not hide stop or disconnect controls.
      return reply();
    }
  }
  if (request.method !== 'POST' || request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json')
    return Response.json({ error: 'Expected a JSON update.' }, { status: 400 });
  const input = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    if (input?.action === 'stop') {
      try {
        await grant.stop();
      } finally {
        await ports.disable();
      }
    } else if (input?.action === 'disconnect' && typeof input.deviceAdmissionId === 'string') {
      await grant.disconnect(input.deviceAdmissionId);
    } else if (input?.action === 'confirm' && typeof input.link === 'string' && typeof input.grantEpoch === 'string') {
      const scope = input.scope as AccountRelayScope;
      const review = currentReview(ports);
      if (!review || !Array.isArray(scope?.workspaces)) return conflict();
      const selectable = new Map(
        review.workspaces.map(({ workspaceId, sessions }) => [
          workspaceId,
          new Set(sessions.map(({ sessionId }) => sessionId)),
        ]),
      );
      for (const workspace of scope.workspaces) {
        const ids = selectable.get(workspace?.workspaceId);
        if (!ids || !Array.isArray(workspace.sessionIds) || !workspace.sessionIds.every((id: string) => ids.has(id)))
          return conflict();
      }
      const epoch = await grant.confirm(input.link, input.grantEpoch, scope);
      const current = () => {
        const state = grant.snapshot();
        return state.link === input.link && state.grantEpoch === epoch && state.enabled;
      };
      if (!current()) return conflict();
      try {
        if (!(await ports.enable())) throw new Error('Relay admission failed.');
        if (!current()) return conflict();
        await ports.persist();
        if (!current()) return conflict();
      } catch {
        // A failed launch must not leave an offline selection available to a later carrier.
        // Never undo a newer review which superseded this one while connecting.
        if (!current()) return conflict();
        try {
          await grant.stop();
        } finally {
          if (!grant.snapshot().enabled) await ports.disable();
        }
        return Response.json(
          { error: 'Could not connect to Po Cloud. Check the connection and review access.' },
          { status: 502 },
        );
      }
    } else return Response.json({ error: 'Invalid remote access update.' }, { status: 400 });
    return reply();
  } catch {
    ports.onNotice('Remote access update failed. Review the current relay grant before retrying.');
    return conflict();
  }
}
