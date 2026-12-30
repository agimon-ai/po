import { Data } from 'effect';

import type { IOS_ERROR_CODES } from '../constants/ios';

export type IosErrorCode = (typeof IOS_ERROR_CODES)[number];

export class IosAcquisitionFailed extends Data.TaggedError('IosAcquisitionFailed')<{ cause: unknown }> {}

/** Every failure a script can branch on carries a stable `code`; the message says what to do next. */
export class IosError extends Data.TaggedError('IosError')<{
  readonly code: IosErrorCode;
  readonly reason: string;
  readonly details?: Readonly<Record<string, unknown>>;
}> {
  override get message(): string {
    return `${this.code}: ${this.reason}`;
  }
}

export function isIosError(error: unknown, code?: IosErrorCode): error is IosError {
  return error instanceof IosError && (code === undefined || error.code === code);
}

export class DevicePoolFailure extends Data.TaggedError('DevicePoolFailure')<{ readonly cause: unknown }> {}
