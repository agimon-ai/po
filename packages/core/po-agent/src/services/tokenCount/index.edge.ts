import { estimateTokens } from '../tokenEstimate';

export const TOKEN_ESTIMATOR = 'estimate';

/** Edge counts use the vocabulary-free estimator. */
export async function loadTokenCounter(): Promise<(text: string) => number> {
  return estimateTokens;
}
