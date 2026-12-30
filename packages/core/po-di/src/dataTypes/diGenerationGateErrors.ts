import { Data } from 'effect';

import type { DiReadyLeaseRejectionReason } from '../services/diGenerationGate';

export class DiReadyLeaseError extends Data.TaggedError('DiReadyLeaseError')<{
  readonly reason: DiReadyLeaseRejectionReason;
  readonly detail?: string;
}> {
  readonly code = 'ready_lease_rejected';
  readonly status = 503;
  override get message(): string {
    return this.detail ?? `Execution lease rejected: ${this.reason}`;
  }
}

export class DiReloadingError extends Data.TaggedError('DiReloadingError')<{}> {
  readonly code = 'reloading';
  readonly status = 503;
  override get message(): string {
    return 'Generation is not accepting requests';
  }
}
