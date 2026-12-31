import type { ParentContextCursor } from '@agimon-ai/po-core/childSession';
import type { IntelligenceAuthorityContext, SteeringPacket } from '@agimon-ai/po-core/intelligence';
import { Option } from 'effect';

import { decodeWakeCheckpoint } from '../../schemas/wakeCheckpoint';
import { isWakeCheckpointNotes } from '../../schemas/wakeDecision';
import { digest } from '../wake';
import type { WakeEvaluationRequest } from '../wake/type';
import { isExcludedWakeEntry } from '../wakeEvaluationBridge';
import type { WakeMainSessionObserver } from '../wakeEvaluationBridge/type';

// The host issues a new generation (and therefore fingerprint) on every mount.
// Bind across mounts to all stable fingerprint inputs, never to the random generation.
export async function checkpointScope(
  owner: { workspaceId: string; sessionId: string },
  profile: string | undefined,
  steering: boolean,
  auth: IntelligenceAuthorityContext | undefined,
) {
  const authority = auth && [
    auth.principalIssuer,
    auth.principalSubject,
    auth.identityKind,
    auth.constituency,
    auth.lane,
    auth.partitionKey,
    auth.spaceId,
    auth.parentSpaceId,
    auth.workspaceId,
    auth.sessionId,
    auth.trustedAssistant,
    auth.seatId,
    [...auth.grants].sort(),
    [...auth.permittedDestinations].sort(),
  ];
  return {
    scope: await digest([owner.workspaceId, owner.sessionId, profile, steering, authority]),
    generation: await digest(auth?.sessionGeneration ?? null),
    fingerprint: await digest(auth?.authorityFingerprint ?? null),
  };
}

async function verifiedCheckpoint(
  input: unknown,
  scope: Awaited<ReturnType<typeof checkpointScope>>,
  now: number,
  forkAt: ParentContextCursor | undefined,
  observer: WakeMainSessionObserver,
) {
  const decoded = decodeWakeCheckpoint(input);
  if (Option.isNone(decoded)) return undefined;
  const data = decoded.value;
  if (
    data.scope !== scope.scope ||
    (data.generation === scope.generation && data.fingerprint !== scope.fingerprint) ||
    data.at > now ||
    now - data.at > 7 * 24 * 60 * 60 * 1000 ||
    forkAt === undefined ||
    data.cursor > forkAt ||
    (data.notes !== undefined && !isWakeCheckpointNotes(data.notes))
  )
    return undefined;
  const delta = await observer.readCommittedEntries(data.cursor as ParentContextCursor);
  if (delta.cursorInvalidated || delta.headEntryId !== forkAt) return undefined;
  return { data, changes: delta.entries.filter((entry) => !isExcludedWakeEntry(entry)) };
}

export async function checkpointHint(...input: Parameters<typeof verifiedCheckpoint>) {
  const verified = await verifiedCheckpoint(...input);
  if (!verified) return undefined;
  const { data, changes } = verified;
  // Index real changes in the inherited history without copying any message or tool content.
  const recent = changes.slice(-16).map((entry) => {
    const role = entry.role ?? entry.message?.role;
    const kind = role === 'user' || role === 'assistant' || role === 'toolResult' ? role : 'event';
    return { cursor: entry.id, kind };
  });
  return JSON.stringify({
    at: data.at,
    outcome: data.outcome,
    reason: data.reason,
    cursor: data.cursor,
    through: input[3],
    changeCount: changes.length,
    recent,
    notes: data.notes,
  });
}

/**
 * Digest of all evidence a reminder check is given, or undefined when any of it is unknown. Collection times and
 * sliding expiry times are left out: the packet is collected again before comparing, so evidence that really expired
 * is missing from it and changes the digest.
 */
export async function checkpointSeen(
  prompt: WakeEvaluationRequest['prompt'],
  packet: SteeringPacket | undefined,
): Promise<string | undefined> {
  if (prompt.slot !== 'reminder' || !packet) return undefined;
  // On a fixed period the evaluator cannot ask for an earlier recheck, so a change by time alone would go unseen.
  if (!(Number(prompt.minPeriodMs) < Number(prompt.maxPeriodMs))) return undefined;
  if (packet.state === 'deferred-required-degraded' || packet.degradedContributors.length > 0) return undefined;
  const items = [
    ...packet.directions,
    ...packet.signals,
    ...packet.guidance,
    ...packet.opportunities,
    ...packet.suppressions,
  ]
    .map(({ observedAt: _observedAt, expiresAt: _expiresAt, provenance, ...item }) =>
      JSON.stringify([provenance.contributorId, item]),
    )
    .sort();
  const inspections = packet.inspections
    .map((handle) => JSON.stringify([handle.contributorId, handle.namespace, handle.operation]))
    .sort();
  const records = (prompt.records ?? []).map((record) => JSON.stringify(record)).sort();
  return digest([packet.state, items, inspections, records, prompt.guidance, prompt.setups, prompt.timeZone]);
}

/** The next moment time alone changes the answer: work falling due, or a recheck the evaluator asked for early. */
export function checkpointChangesAt(
  prompt: WakeEvaluationRequest['prompt'],
  nextWakeMs: number | undefined,
  now: number,
): number | undefined {
  const times = (prompt.records ?? []).flatMap(({ dueAt }) => (dueAt !== undefined && dueAt > now ? [dueAt] : []));
  if (nextWakeMs !== undefined && nextWakeMs < (prompt.maxPeriodMs ?? 0)) times.push(now + nextWakeMs);
  return times.length > 0 ? Math.floor(Math.min(...times)) : undefined;
}

/** The saved quiet check, only when it is proven that nothing it saw has changed since. */
export async function unchangedCheckpoint(seen: string | undefined, ...input: Parameters<typeof verifiedCheckpoint>) {
  if (seen === undefined) return undefined;
  const verified = await verifiedCheckpoint(...input);
  if (!verified || verified.changes.length > 0) return undefined;
  const { data } = verified;
  if (data.outcome !== 'no-op' || data.seen !== seen) return undefined;
  return data.changesAt === undefined || input[2] < data.changesAt ? data : undefined;
}
