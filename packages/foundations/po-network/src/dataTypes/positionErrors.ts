import { Data } from 'effect';

import type { PositionChartFault } from '../services/positions/type';

const FAULT_MESSAGE: Record<PositionChartFault['kind'], string> = {
  cycle: 'This line would make positions report to each other in a loop.',
  'unknown-supervisor': 'The position it reports to does not exist.',
  'two-leads': 'This workspace already has a lead position.',
  'holder-taken': 'This assistant already fills another position.',
};

export class PositionRevisionError extends Data.TaggedError('PositionRevisionError')<{
  readonly current: number;
}> {
  override get message(): string {
    return 'The org chart changed since you opened it. Review the current chart and try again.';
  }
}

export class PositionChartError extends Data.TaggedError('PositionChartError')<{
  readonly fault: PositionChartFault;
}> {
  override get message(): string {
    return FAULT_MESSAGE[this.fault.kind];
  }
}

export class PositionAssignmentError extends Data.TaggedError('PositionAssignmentError')<{
  readonly message: string;
}> {}
