export type SessionFinishedDecision =
  | { readonly action: 'finished' }
  | { readonly action: 'recheck'; readonly delayMs: number }
  | { readonly action: 'hold'; readonly delayMs: number; readonly holdingSince: number }
  | { readonly action: 'stand-down' }
  | { readonly action: 'unavailable' };
