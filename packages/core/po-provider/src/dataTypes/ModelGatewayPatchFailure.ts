import { Data } from 'effect';

export class ModelGatewayPatchFailure extends Data.TaggedError('ModelGatewayPatchFailure')<{
  readonly message: string;
}> {}
