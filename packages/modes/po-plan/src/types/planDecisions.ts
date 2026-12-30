/**
 * Plan decision wire shapes shared by the decisions service, the plans API, and the page.
 */

/** Who recorded a decision: the planning agent, or a person correcting it from the Plan surface. */
export type PlanDecisionAuthor = 'agent' | 'person';

/** One structured decision bound to the plan revision it was recorded against. */
export interface PlanDecision {
  /** Stable within one plan, such as `d3`. */
  readonly id: string;
  readonly topic: string;
  readonly decision: string;
  readonly rationale: string;
  readonly alternatives?: readonly string[];
  readonly author: PlanDecisionAuthor;
  /** The earlier decision this one replaces; the replaced record stays for history. */
  readonly supersedesId?: string;
  /** SHA-256 of the plan file when the decision was recorded. */
  readonly revision: string;
  readonly recordedAt: string;
}

/** What a caller supplies; the service assigns id, author, revision, and time. */
export interface PlanDecisionInput {
  readonly topic: string;
  readonly decision: string;
  readonly rationale: string;
  readonly alternatives?: readonly string[];
  readonly supersedesId?: string;
}

/** The sidecar file beside a plan document. */
export interface PlanDecisionsFile {
  readonly version: 1;
  readonly decisions: readonly PlanDecision[];
}

/** A read answer: every record, the ones still in force, and the plan revision they were read against. */
export interface PlanDecisionsView {
  readonly decisions: readonly PlanDecision[];
  readonly active: readonly PlanDecision[];
  readonly revision: string;
}
