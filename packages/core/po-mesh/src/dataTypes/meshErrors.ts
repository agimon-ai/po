import { Data } from 'effect';

export class RelayRequestFailure extends Data.TaggedError('RelayRequestFailure')<{ message: string }> {}

export class MeshStorageError extends Data.TaggedError('MeshStorageError')<{ cause: unknown }> {}
export class MeshDecodeError extends Data.TaggedError('MeshDecodeError')<{ cause: unknown }> {}
export class MeshInvariantError extends Data.TaggedError('MeshInvariantError')<{ cause: Error }> {}
export class ConfigurationProposalError extends Data.TaggedError('ConfigurationProposalError')<{ cause: Error }> {}
export class RosterLinkFailure extends Data.TaggedError('RosterLinkFailure')<{ cause: unknown }> {}
