import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';
import type { PoChildReportService } from '@agimon-ai/po-core/hubChannel';

export interface ChildReportGateOptions {
  readonly formatSteerText: (parentSessionId: string) => string;
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly ledger: PoChildReportService;
  readonly session: () => Pick<PoHeadlessSession, 'activity' | 'entriesNewestFirst' | 'admitMessage'> | undefined;
  /** Other awaited background work still runs, so the child is not done yet. */
  readonly otherWorkPending: () => boolean;
  /** The child can answer a reminder with `network.send({ terminal: true })`. */
  readonly canSteer: () => boolean;
  /** The hold changed; republish the background-work snapshot. */
  readonly onHoldChange: () => void;
  readonly onError: (error: unknown) => void;
  readonly delayMs?: number;
}
