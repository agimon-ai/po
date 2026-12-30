import { fileMutationRunner } from '@agimon-ai/po-core/platform';

// The platform queue coordinates other packages too. Hold its turn in the
// caller's scope, including until any uninterruptible publication has settled.
export function mutationTurn(key: string) {
  return fileMutationRunner.acquireTurn(key);
}
