export const TOKEN_ESTIMATOR = 'gpt-tokenizer';

let counter: Promise<(text: string) => number> | undefined;

/** Load the Node tokenizer only when a count is requested. */
export function loadTokenCounter(): Promise<(text: string) => number> {
  counter ??= import('gpt-tokenizer').then(({ countTokens }) => countTokens);
  return counter;
}
