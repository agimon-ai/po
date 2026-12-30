import {
  ExecutionAdmissionSchema,
  ExecutionProbeSchema,
  type ExecutionAdmission,
  type ExecutionControl,
  type ExecutionProbe,
  type ExecutionReceipt,
  type HostRef,
  type RemoteExecutionService,
} from '@agimon-ai/po-core/sharedModels';
import { PoWorkflowRunRefSchema } from '@agimon-ai/po-core/workflow';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

import type { DestinationPorts, PlacementIntent, PlacementPorts } from './type';
export { createPlacementJournal } from './journal';
export type { DestinationPorts, PlacementIntent, PlacementJournal, PlacementPorts } from './type';

type Ports = PlacementPorts | DestinationPorts;
type Reason = Extract<ExecutionReceipt, { state: 'rejected' }>['reason'];
const strict = { additionalProperties: false };
const id = Type.String({ minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9._:@-]+$' });
const control = { attemptId: id, controlId: id, generation: Type.Integer({ minimum: 0 }) };
const controlSchema = Type.Union([
  Type.Object(
    { ...control, action: Type.Union([Type.Literal('pause'), Type.Literal('resume'), Type.Literal('cancel')]) },
    strict,
  ),
  Type.Object(
    { ...control, action: Type.Literal('steer'), message: Type.String({ minLength: 1, maxLength: 4000 }) },
    strict,
  ),
]);
const pageSchema = Type.Object(
  {
    events: Type.Array(Type.String(), { maxItems: 100 }),
    cursor: Type.Optional(Type.String({ maxLength: 4096 })),
    snapshot: Type.Optional(Type.String()),
  },
  strict,
);
const targetSchema = Type.Object({ networkId: id, hostId: id, workspaceId: id, sessionId: id }, strict);
const rejectionReasons: readonly Reason[] = ['invalid', 'conflict', 'denied', 'incompatible', 'quota'];
function reject(attemptId: string, reason: Reason): ExecutionReceipt {
  return { attemptId, state: 'rejected', reason };
}
function same(a: HostRef, b: HostRef) {
  return a.networkId === b.networkId && a.hostId === b.hostId;
}
function matches(input: ExecutionProbe, target: HostRef) {
  const { placement } = input;
  return placement.mode === 'auto' || (placement.mode === 'host' && same(placement.target, target));
}
export async function placementDigest(authority: string, input: ExecutionAdmission | ExecutionControl) {
  const body = JSON.stringify([authority, input], (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function refusal(ports: DestinationPorts, input: ExecutionAdmission): Promise<Reason | undefined> {
  const g = await ports.gate(input);
  if (!(g.authenticated && g.enrolled && g.member && g.workspace && g.providerConsent && g.operation && g.approved))
    return 'denied';
  const c = g.child;
  if (
    !g.compatible ||
    (input.kind === 'child' &&
      !(c?.durableParent && c.delegation && c.restrictions && c.sharing && c.cancellation && c.reconciliation))
  )
    return 'incompatible';
  if (!g.capacity) return 'quota';
  return undefined;
}
async function finish(ports: Ports, intent: PlacementIntent, receipt: ExecutionReceipt | undefined) {
  if (!receipt || receipt.attemptId !== intent.receipt.attemptId || receipt.state === 'pending') return intent.receipt;
  if (receipt.state === 'rejected') {
    if (!rejectionReasons.includes(receipt.reason)) return intent.receipt;
    return ports.journal.finish({ ...intent, receipt: reject(receipt.attemptId, receipt.reason) });
  }
  if (receipt.state === 'registered') {
    const { target, kind } = receipt.ref;
    if (
      !same(target, intent.target) ||
      target.workspaceId !== intent.workspaceId ||
      kind !== intent.kind ||
      !Check(targetSchema, target) ||
      (receipt.ref.kind === 'workflow' && !Check(PoWorkflowRunRefSchema, receipt.ref.run)) ||
      !Number.isSafeInteger(receipt.generation) ||
      receipt.generation < 0
    )
      return intent.receipt;
    const ref =
      receipt.ref.kind === 'workflow'
        ? { kind: receipt.ref.kind, target, run: receipt.ref.run }
        : { kind: receipt.ref.kind, target };
    return ports.journal.finish({
      ...intent,
      receipt: { attemptId: receipt.attemptId, state: 'registered', generation: receipt.generation, ref },
    });
  }
  return intent.receipt;
}
function service(ports: Ports): RemoteExecutionService {
  async function probe(input: ExecutionProbe) {
    if (
      !Check(ExecutionProbeSchema, input) ||
      input.placement.mode === 'local' ||
      !(await ports.authorize('probe', input)) ||
      'host' in ports
    )
      return [];
    return (await ports.candidates(input))
      .filter((target) => matches(input, target) && Check(id, target.networkId) && Check(id, target.hostId))
      .map(({ networkId, hostId }) => ({ networkId, hostId }));
  }
  async function read(attemptId: string) {
    if (!Check(id, attemptId) || !(await ports.authorize('read', attemptId))) return undefined;
    const row = await ports.journal.get(attemptId);
    if (!row || row.receipt.state !== 'pending') return row?.receipt;
    const receipt =
      'host' in ports ? await ports.recover(attemptId) : await ports.destination(row.target).read(attemptId);
    return finish(ports, row, receipt);
  }
  async function admit(input: ExecutionAdmission): Promise<ExecutionReceipt> {
    const { attemptId, ...request } = input;
    if (!Check(id, attemptId)) throw new Error('Invalid attempt');
    if (!Check(ExecutionAdmissionSchema, input) || input.placement.mode === 'local')
      return reject(attemptId, 'invalid');
    if (!(await ports.authorize('admit', input))) return reject(attemptId, 'denied');
    const hash = await placementDigest(ports.authority, input);
    const pending: ExecutionReceipt = { attemptId, state: 'pending' };
    const reconcile = async (row: PlacementIntent) =>
      row.digest !== hash ? reject(attemptId, 'conflict') : ((await read(attemptId)) ?? pending);
    const previous = await ports.journal.get(attemptId);
    if (previous) return reconcile(previous);
    const target = 'host' in ports ? ports.host : (await probe(request))[0];
    if (!target || !matches(input, target)) return reject(attemptId, 'incompatible');
    const denied = 'host' in ports ? await refusal(ports, input) : undefined;
    const result = await ports.journal.reserve(
      {
        digest: hash,
        target,
        kind: input.kind,
        workspaceId: input.workspaceId,
        receipt: pending,
        ...(input.kind === 'child'
          ? { child: { delegationId: input.delegationId, parentGeneration: input.parentGeneration } }
          : {}),
      },
      !('host' in ports) && input.kind === 'session' ? { starts: 5, windowMs: 3600000 } : undefined,
    );
    if (result === 'quota') return reject(attemptId, 'quota');
    if (!result.created) return reconcile(result.intent);
    // From reservation onward even a disconnected caller must reconcile this exact host.
    try {
      if ('host' in ports) {
        const reason = denied ?? (await refusal(ports, input));
        return await finish(ports, result.intent, reason ? reject(attemptId, reason) : await ports.commit(input));
      }
      return await finish(ports, result.intent, await ports.destination(target).admit(input));
    } catch {
      await ports.journal.uncertain(attemptId);
      return pending;
    }
  }
  async function route(operation: 'observe' | 'control', attemptId: string, request?: ExecutionControl) {
    const row = await ports.journal.get(attemptId);
    if (
      !row ||
      row.receipt.state !== 'registered' ||
      (operation === 'control' && request?.generation !== row.receipt.generation) ||
      !(await ports.authorize(operation, attemptId, request))
    )
      throw new Error('Execution unavailable');
    return 'host' in ports ? ports.runtime : ports.destination(row.target);
  }
  return {
    probe: async (input) => {
      try {
        return await probe(structuredClone(input));
      } catch {
        return [];
      }
    },
    admit: async (input) => {
      try {
        return await admit(structuredClone(input));
      } catch {
        throw new Error('Execution unavailable');
      }
    },
    read: async (id) => {
      try {
        return await read(id);
      } catch {
        return undefined;
      }
    },
    async observe(input) {
      try {
        const { attemptId, cursor } = input;
        const limit = input.limit ?? 100;
        if (!Check(id, attemptId) || (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 4096)))
          throw new Error('Invalid observation');
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit');
        const runtime = await route('observe', attemptId);
        const page = await runtime.observe({ attemptId, cursor, limit });
        if (!Check(pageSchema, page) || page.events.length > limit) throw new Error('Invalid page');
        return page;
      } catch {
        throw new Error('Execution unavailable');
      }
    },
    async control(input) {
      try {
        const request = structuredClone(input);
        if (!Check(controlSchema, request) || request.controlId === request.attemptId)
          throw new Error('Invalid control');
        const runtime = await route('control', request.attemptId, request);
        if (!('host' in ports)) return await runtime.control(request);
        const hash = await placementDigest(ports.authority, request);
        const state = await ports.journal.reserveControl(request.controlId, hash);
        if (state === 'applied') return;
        if (state !== 'new') throw new Error('Control unavailable');
        await runtime.control(request);
        await ports.journal.completeControl(request.controlId, hash);
      } catch {
        throw new Error('Execution unavailable');
      }
    },
  };
}
export function createRemoteExecutionService(ports: PlacementPorts) {
  return service(ports);
}
export function createExecutionDestination(ports: DestinationPorts): Omit<RemoteExecutionService, 'probe'> {
  return service(ports);
}
