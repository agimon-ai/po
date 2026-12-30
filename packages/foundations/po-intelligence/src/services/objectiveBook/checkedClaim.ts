import type { PoEvidenceCheckRequest, PoEvidenceCheckResult } from '@agimon-ai/po-core/review';

import { ObjectiveBookError, ObjectiveRevisionError } from '../../dataTypes/objectiveBookErrors';
import { type ObjectivePeriod, objectivePeriod } from '../objectivePeriod';
import { keyText } from './rows';
import type {
  BookCaller,
  BookObjective,
  ObjectiveClaimInput,
  ObjectiveKey,
  ObjectiveProof,
  ObjectiveReading,
} from './type';

export type EvidenceCheck = (request: PoEvidenceCheckRequest) => Promise<PoEvidenceCheckResult>;

export interface ClaimFacts {
  readonly proof: ObjectiveProof;
  readonly sourceId: string;
  /** The period the proof was checked for. A result never lands in another one. */
  readonly periodStart?: number;
  /** Set only by a source, which may report a closed period and a falling total. */
  readonly period?: ObjectivePeriod;
}

interface CheckedClaimOptions {
  readonly now: () => number;
  readonly mayClaim: (caller: BookCaller, key: ObjectiveKey) => void;
  readonly readObjective: (key: ObjectiveKey) => Promise<BookObjective | undefined>;
  readonly readReading: (readingId: string) => Promise<ObjectiveReading | undefined>;
  readonly claim: (
    caller: BookCaller,
    input: Omit<ObjectiveClaimInput, 'toolCallId'> & { readonly evidenceKey: string },
    facts: ClaimFacts,
  ) => Promise<ObjectiveReading>;
}

/**
 * Checks one tool result before the transaction, because a review takes seconds. The claim then rechecks the seat,
 * revision, period and evidence as it saves.
 */
export function createCheckedClaim(options: CheckedClaimOptions) {
  return async (
    caller: BookCaller,
    { toolCallId, ...input }: ObjectiveClaimInput,
    check: EvidenceCheck,
  ): Promise<ObjectiveReading> => {
    options.mayClaim(caller, input.key);
    const saved = await options.readReading(input.readingId);
    if (saved) {
      if (keyText(saved.key) !== keyText(input.key) || saved.amount !== input.amount)
        throw new ObjectiveBookError({ fault: 'reading-conflict' });
      return saved;
    }
    const objective = await options.readObjective(input.key);
    if (!objective) throw new ObjectiveBookError({ fault: 'missing' });
    if (objective.revision !== input.expectedRevision)
      throw new ObjectiveRevisionError({ current: objective.revision });
    const at = options.now();
    const period = objectivePeriod(objective, at);
    const amount = String(input.amount) + ' ' + objective.unit;
    const result = await check({
      statement: objective.measure + ': ' + amount,
      checks: [
        'Done when: ' + objective.doneCondition,
        'Evidence needed: ' + objective.requiredEvidence,
        objective.kind === 'count'
          ? 'The records show exactly ' + amount + ' that are new, not a running total.'
          : 'The records show that the latest value is exactly ' + amount + '.',
      ],
      since: period.start,
      until: Math.min(period.end, at + 1),
      citations: [toolCallId],
    });
    if (result.state === 'refused') throw new ObjectiveBookError({ fault: 'not-proved', detail: result.feedback });
    const proved = result.state === 'proved';
    // The host names the call, so citing it by another ID never counts it twice.
    const reference = proved ? result.references[0] : toolCallId;
    if (reference === undefined) throw new ObjectiveBookError({ fault: 'not-proved' });
    return options.claim(
      caller,
      { ...input, evidenceKey: 'tool:' + caller.sessionId + ':' + reference },
      proved
        ? { proof: 'checked', sourceId: 'evidence-check', periodStart: period.start }
        : { proof: 'claimed', sourceId: 'assistant' },
    );
  };
}
