import { ExecutionProbeSchema, type RemoteExecutionService } from '@agimon-ai/po-core/sharedModels';
import { Option, Schema } from 'effect';
import { Check } from 'typebox/value';

const attemptId = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/));
const decodeLaunch = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ action: Schema.Literal('read'), attemptId }),
    Schema.Struct({
      action: Schema.Literal('launch'),
      attemptId,
      hostId: Schema.String,
      name: Schema.String,
      brief: Schema.String,
    }),
  ]),
  { onExcessProperty: 'error' },
);

/** Never accept a caller-supplied placement, principal, grant, or coordinator generation. */
export async function browserLaunch(
  execution: RemoteExecutionService,
  networkId: string,
  workspaceId: string,
  input: unknown,
) {
  const decoded = decodeLaunch(input);
  if (Option.isNone(decoded)) return;
  const body = decoded.value;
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
