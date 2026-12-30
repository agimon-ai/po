/** A repeating period, or one deadline. */
export type ObjectiveTiming =
  | {
      readonly window: { readonly period: 'daily' | 'weekly' | 'monthly'; readonly timeZone: string };
      readonly deadline?: never;
    }
  | { readonly deadline: string; readonly window?: never };

export interface ObjectivePeriod {
  readonly start: number;
  readonly end: number;
}
