import { ExecutionProbeSchema, type RemoteExecutionService } from '@agimon-ai/po-core/sharedModels';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

const attemptId = Type.String({ pattern: '^[a-f0-9-]{36}$' });
const schema = Type.Union([
  Type.Object({ action: Type.Literal('read'), attemptId }, { additionalProperties: false }),
  Type.Object(
    { action: Type.Literal('launch'), attemptId, hostId: Type.String(), name: Type.String(), brief: Type.String() },
    { additionalProperties: false },
  ),
]);

/** Never accept a caller-supplied placement, principal, grant, or coordinator generation. */
export async function browserLaunch(
  execution: RemoteExecutionService,
  networkId: string,
  workspaceId: string,
  body: unknown,
) {
  if (!Check(schema, body)) return;
  if (body.action === 'read') return execution.read(body.attemptId);
  const probe = {
    kind: 'session',
    workspaceId,
    name: body.name,
    brief: body.brief,
    placement: { mode: 'host', target: { networkId, hostId: body.hostId } },
  } as const;
  if (!Check(ExecutionProbeSchema, probe)) return;
  const targets = await execution.probe(probe);
  if (!targets.some((t) => t.networkId === networkId && t.hostId === body.hostId))
    return { attemptId: body.attemptId, state: 'rejected', reason: 'incompatible' } as const;
  return execution.admit({ ...probe, attemptId: body.attemptId });
}
