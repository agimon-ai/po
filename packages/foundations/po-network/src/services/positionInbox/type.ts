import type { PoPositionInboxItem, PoPositionInboxSource, PoPositionsService } from '@agimon-ai/po-core/hubChannel';

export interface PositionInboxOptions {
  readonly verifyCaller: PoPositionsService['verifyCaller'];
  readonly onError: (error: unknown) => void;
}

export interface PositionInbox extends Pick<PoPositionsService, 'inbox' | 'registerInboxSource' | 'attachInbox'> {
  /** Rechecks every attached session, after the chart, a tenure or a source changed. */
  refresh(): void;
  close(): Promise<void>;
}

export interface PositionInboxEntry {
  readonly source: PoPositionInboxSource;
  readonly item: PoPositionInboxItem;
}
