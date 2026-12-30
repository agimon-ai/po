import { Data } from 'effect';

export class SignInCancelled extends Data.TaggedError('SignInCancelled')<{ message: string }> {}

export class CloudEnrollmentUnavailable extends Data.TaggedError('CloudEnrollmentUnavailable')<{
  readonly status: number;
}> {}

export class OrgPluginLibraryError extends Data.TaggedError('OrgPluginLibraryError')<{
  readonly status: number;
}> {
  override get message(): string {
    return `Po Cloud could not read this organization's plugin library (${this.status}).`;
  }
}
