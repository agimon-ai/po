import type { HomeBlockerSnapshot, HomeBlockerResult } from '../schemas/homeBlocker';

export type BlockerCard = HomeBlockerSnapshot['items'][number];
export interface BlockerViewState {
  snapshot?: HomeBlockerSnapshot;
  busy: boolean;
  notice?: string;
  details?: { id: string; lines: string[] };
}
export type BlockerReply = HomeBlockerResult | undefined;
