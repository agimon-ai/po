import { Data } from 'effect';

export class ObjectiveRevisionError extends Data.TaggedError('ObjectiveRevisionError')<{
  readonly current: number;
}> {
  override get message(): string {
    return 'This objective changed since you read it. Review the current version and try again.';
  }
}

export type ObjectiveBookFault =
  | 'exists'
  | 'missing'
  | 'retired'
  | 'parent-missing'
  | 'cycle'
  | 'invalid'
  | 'evidence-used'
  | 'not-proved'
  | 'not-shared'
  | 'reading-missing'
  | 'reading-conflict'
  | 'not-allowed'
  | 'positions-unavailable'
  | 'paused'
  | 'changed'
  | 'decision-missing'
  | 'too-many-views'
  | 'view-missing'
  | 'correction-missing';

const MESSAGE: Record<ObjectiveBookFault, string> = {
  'not-proved': 'The cited tool result does not prove this amount. Nothing was saved.',
  'not-shared': 'The owner does not share this number with this objective.',
  exists: 'An objective with this ID already belongs to this owner.',
  missing: 'This objective does not exist.',
  retired: 'This objective is retired and takes no new results.',
  'parent-missing': 'The parent objective does not exist or is retired.',
  cycle: 'This link would make objectives support each other in a loop.',
  invalid: 'This objective is not valid.',
  'evidence-used': 'This evidence already counts toward this objective tree. Correct the earlier result instead.',
  'reading-missing': 'This result does not exist or was already replaced.',
  'reading-conflict': 'A different result was already recorded under this ID.',
  'not-allowed': 'Only the assistant that fills the position now may do this.',
  paused: 'The owner paused objectives. You can still read them.',
  changed: 'This changed since you read it. Read it again before you answer.',
  'decision-missing': 'This decision does not exist or is no longer waiting.',
  'too-many-views': 'This position already has 20 views. Remove one first.',
  'view-missing': 'This version of the page no longer exists. Open the page again.',
  'correction-missing': 'This correction does not exist or belongs to another position.',
  'positions-unavailable': 'Org chart positions are unavailable, so this cannot be checked.',
};

export class ObjectiveBookError extends Data.TaggedError('ObjectiveBookError')<{
  readonly fault: ObjectiveBookFault;
  readonly detail?: string;
}> {
  override get message(): string {
    return this.detail === undefined ? MESSAGE[this.fault] : MESSAGE[this.fault] + ' ' + this.detail;
  }
}

/** Undoes a trial run of a setup. The objective book always catches it. */
export class TrialEnd extends Data.TaggedError('TrialEnd')<{}> {}
