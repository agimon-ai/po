import type { PlanDecision, PlanDecisionInput, PlanDecisionsView } from '../../../../../../types/planDecisions';

/**
 * View logic the Plan Decisions section shares across web and native: which
 * records are history, which were made on an earlier plan version, and the
 * correction draft a person fills in. Host-neutral and stateless.
 */

/** What the inline correction form holds; it always names the record it replaces. */
export interface PlanDecisionDraft {
  readonly supersedesId: string;
  readonly topic: string;
  readonly decision: string;
  readonly rationale: string;
}

/** Records no longer in force, newest first, so history reads back from the latest change. */
export function supersededDecisions(view: PlanDecisionsView): readonly PlanDecision[] {
  const active = new Set(view.active.map((record) => record.id));
  return view.decisions.filter((record) => !active.has(record.id)).reverse();
}

/** True when the record was recorded against a plan revision other than the current one. */
export function madeOnEarlierRevision(record: PlanDecision, currentRevision: string): boolean {
  return currentRevision !== '' && record.revision !== currentRevision;
}

/** A correction starts from the record's topic; the decision and rationale are the person's own. */
export function draftFor(record: PlanDecision): PlanDecisionDraft {
  return { supersedesId: record.id, topic: record.topic, decision: '', rationale: '' };
}

/** A draft can be posted once every field has text. */
export function isDraftComplete(draft: PlanDecisionDraft): boolean {
  return draft.topic.trim() !== '' && draft.decision.trim() !== '' && draft.rationale.trim() !== '';
}

/** The POST body: a new record that supersedes the old one, never an edit of it. */
export function correctionInput(draft: PlanDecisionDraft): PlanDecisionInput {
  return {
    topic: draft.topic.trim(),
    decision: draft.decision.trim(),
    rationale: draft.rationale.trim(),
    supersedesId: draft.supersedesId,
  };
}
