import type { FileSystem, PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect, Result, type Path } from 'effect';

import type {
  PlanDecision,
  PlanDecisionAuthor,
  PlanDecisionInput,
  PlanDecisionsFile,
  PlanDecisionsView,
} from '../../types/planDecisions';
import { planTry, planRefusal } from '../planEffects';
import { readPlanBytesEffect } from '../planFiles';
import { mutationTurn } from '../planFiles/mutation';
import { publishDecisions } from './publish';

/**
 * Structured plan decisions, kept in a JSON sidecar beside the plan document.
 *
 * Each record carries the SHA-256 of the plan it was recorded against, so a
 * reader can tell a decision made on an earlier revision. Corrections never
 * edit a record in place: they append a new one with `supersedesId`, and the
 * replaced record stays for history. complete_plan pins the digest of the
 * whole list, so a decision added after the review was queued invalidates it.
 */

export const PLAN_DECISION_LIMITS = Object.freeze({
  decisions: 64,
  topic: 200,
  text: 4096,
  alternatives: 16,
  alternative: 1024,
  fileBytes: 512 * 1024,
});
const MAX_PLAN_BYTES = 1024 * 1024;

/** `plan.md` keeps its decisions in `plan.decisions.json`. */
export function planDecisionsPath(planPath: string): string {
  return planPath.replace(/\.md$/iu, '') + '.decisions.json';
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function boundedText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Decision ${name} must be a nonempty string.`);
  const text = value.trim();
  if (text.length > max) throw new Error(`Decision ${name} is longer than ${max} characters.`);
  return text;
}

/** Validates caller input; unknown fields are refused so a typo does not vanish silently. */
export function parsePlanDecisionInput(value: unknown): PlanDecisionInput {
  if (!isRecord(value)) throw new Error('A decision is an object with topic, decision, and rationale.');
  const allowed = new Set(['topic', 'decision', 'rationale', 'alternatives', 'supersedesId']);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`Unknown decision fields: ${unknown.join(', ')}.`);
  const alternatives = value.alternatives;
  if (alternatives !== undefined) {
    if (!Array.isArray(alternatives) || alternatives.length > PLAN_DECISION_LIMITS.alternatives)
      throw new Error(`Decision alternatives must be a list of at most ${PLAN_DECISION_LIMITS.alternatives} strings.`);
  }
  const supersedesId = value.supersedesId;
  if (supersedesId !== undefined && (typeof supersedesId !== 'string' || !supersedesId))
    throw new Error('Decision supersedesId must be a decision id.');
  return {
    topic: boundedText(value.topic, 'topic', PLAN_DECISION_LIMITS.topic),
    decision: boundedText(value.decision, 'decision', PLAN_DECISION_LIMITS.text),
    rationale: boundedText(value.rationale, 'rationale', PLAN_DECISION_LIMITS.text),
    ...(alternatives === undefined
      ? {}
      : {
          alternatives: (alternatives as unknown[]).map((item) =>
            boundedText(item, 'alternative', PLAN_DECISION_LIMITS.alternative),
          ),
        }),
    ...(supersedesId === undefined ? {} : { supersedesId }),
  };
}

function parseFile(text: string): readonly PlanDecision[] {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.decisions))
    throw new Error('The plan decisions file is not a version 1 decisions file.');
  return parsed.decisions.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.revision !== 'string' ||
      typeof entry.recordedAt !== 'string' ||
      (entry.author !== 'agent' && entry.author !== 'person')
    )
      throw new Error('The plan decisions file holds a malformed record.');
    const input = parsePlanDecisionInput({
      topic: entry.topic,
      decision: entry.decision,
      rationale: entry.rationale,
      ...(entry.alternatives === undefined ? {} : { alternatives: entry.alternatives }),
      ...(entry.supersedesId === undefined ? {} : { supersedesId: entry.supersedesId }),
    });
    return { id: entry.id, ...input, author: entry.author, revision: entry.revision, recordedAt: entry.recordedAt };
  });
}

/** Records not replaced by a later one, in recording order. */
export function activePlanDecisions(decisions: readonly PlanDecision[]): readonly PlanDecision[] {
  const replaced = new Set(decisions.flatMap((entry) => (entry.supersedesId ? [entry.supersedesId] : [])));
  return decisions.filter((entry) => !replaced.has(entry.id));
}

/** The value complete_plan pins; undefined when there are no decisions so older pins stay valid. */
export function planDecisionsDigest(decisions: readonly PlanDecision[]): string | undefined {
  return decisions.length ? sha256(JSON.stringify(decisions)) : undefined;
}

/** The Markdown section appended to the approval card, listing decisions still in force. */
export function formatPlanDecisions(decisions: readonly PlanDecision[], revision: string): string {
  const lines = ['## Pinned decisions', ''];
  for (const entry of activePlanDecisions(decisions)) {
    const notes = [
      entry.author === 'person' ? 'corrected by a person' : 'recorded by the agent',
      ...(entry.supersedesId ? [`replaces ${entry.supersedesId}`] : []),
      ...(entry.revision === revision ? [] : ['recorded on an earlier plan revision']),
    ];
    lines.push(`- **${entry.id} ${entry.topic}:** ${entry.decision} (${notes.join('; ')})`);
    lines.push(`  - Rationale: ${entry.rationale}`);
    if (entry.alternatives?.length) lines.push(`  - Alternatives: ${entry.alternatives.join('; ')}`);
  }
  return lines.join('\n');
}

const isMissing = (error: unknown): boolean => {
  for (let current: unknown = error; isRecord(current) || current instanceof Error;) {
    if ((current as { code?: unknown }).code === 'ENOENT') return true;
    const next = (current as { cause?: unknown }).cause;
    if (next === current) break;
    current = next;
  }
  return false;
};

/** Every decision for a plan; an absent sidecar is an empty list, a corrupt one fails. */
export const readPlanDecisionsEffect = Effect.fnUntraced(function* (
  planPath: string,
  fileSystem?: FileSystem,
  files?: PoGuardedFiles | null,
) {
  const read = yield* Effect.result(
    readPlanBytesEffect(planDecisionsPath(planPath), PLAN_DECISION_LIMITS.fileBytes, fileSystem, files),
  );
  if (Result.isFailure(read)) {
    if (isMissing(read.failure)) return [] as readonly PlanDecision[];
    return yield* Effect.fail(read.failure);
  }
  if (read.success.length > PLAN_DECISION_LIMITS.fileBytes)
    return yield* Effect.fail(planRefusal('The plan decisions file is too large.'));
  return yield* planTry(() => parseFile(new TextDecoder('utf-8', { ignoreBOM: true }).decode(read.success)));
});

/** Reads decisions together with the plan revision they are answered against. */
export const planDecisionsViewEffect = Effect.fnUntraced(function* (
  planPath: string,
  fileSystem?: FileSystem,
  files?: PoGuardedFiles | null,
) {
  const raw = yield* readPlanBytesEffect(planPath, MAX_PLAN_BYTES, fileSystem, files);
  if (raw.length > MAX_PLAN_BYTES) return yield* Effect.fail(planRefusal('The plan is too large.'));
  const decisions = yield* readPlanDecisionsEffect(planPath, fileSystem, files);
  return { decisions, active: activePlanDecisions(decisions), revision: sha256(raw) } satisfies PlanDecisionsView;
});

/** Appends one decision under the sidecar's mutation turn and returns it. */
export const recordPlanDecisionEffect = Effect.fnUntraced(function* (
  path: Path.Path,
  planPath: string,
  value: unknown,
  author: PlanDecisionAuthor,
  fileSystem?: FileSystem,
  files?: PoGuardedFiles | null,
) {
  const input = yield* planTry(() => parsePlanDecisionInput(value));
  if (files === null) return yield* Effect.fail(planRefusal('Plan decisions require guarded files.'));
  const target = planDecisionsPath(planPath);
  yield* mutationTurn(target);
  const raw = yield* readPlanBytesEffect(planPath, MAX_PLAN_BYTES, fileSystem, files);
  if (raw.length > MAX_PLAN_BYTES) return yield* Effect.fail(planRefusal('The plan is too large.'));
  const existing = yield* readPlanDecisionsEffect(planPath, fileSystem, files);
  if (existing.length >= PLAN_DECISION_LIMITS.decisions)
    return yield* Effect.fail(planRefusal(`A plan holds at most ${PLAN_DECISION_LIMITS.decisions} decisions.`));
  if (input.supersedesId !== undefined) {
    if (!existing.some((entry) => entry.id === input.supersedesId))
      return yield* Effect.fail(planRefusal(`No decision ${input.supersedesId} exists to supersede.`));
    if (existing.some((entry) => entry.supersedesId === input.supersedesId))
      return yield* Effect.fail(planRefusal(`Decision ${input.supersedesId} was already superseded.`));
  }
  const recorded: PlanDecision = {
    id: `d${existing.length + 1}`,
    ...input,
    author,
    revision: sha256(raw),
    recordedAt: new Date().toISOString(),
  };
  const file: PlanDecisionsFile = { version: 1, decisions: [...existing, recorded] };
  yield* Effect.uninterruptible(
    publishDecisions(path, target, JSON.stringify(file, null, 2) + '\n', fileSystem, files ?? undefined),
  );
  return recorded;
}, Effect.scoped);
