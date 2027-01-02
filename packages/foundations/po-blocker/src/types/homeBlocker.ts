import type { HomeBlockerSnapshot, HomeBlockerResult } from '../schemas/homeBlocker';

export type BlockerCard = HomeBlockerSnapshot['items'][number];
export interface BlockerRequestProps {
  requestIntent?: { sessionId: string; requestId: string; revision: number; workspaceId?: string };
  onRequestConsumed?: () => void;
}
export interface BlockerViewState {
  request?: BlockerRequestProps['requestIntent'];
  snapshot?: HomeBlockerSnapshot;
  busy: boolean;
  notice?: string;
  details?: { id: string; lines: string[] };
}
export type BlockerReply = HomeBlockerResult | undefined;
