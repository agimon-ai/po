import type { PoLegacyBlockerSourceService, PoPositionBlockersService } from '@agimon-ai/po-core/hubChannel';

export interface PositionBlockerOptions {
  readonly legacy: () => PoLegacyBlockerSourceService | undefined;
  readonly operational: PoPositionBlockersService;
  /** The host forwards changes from feedback, including mount and unmount. */
  readonly onLegacyChanged: PoPositionBlockersService['onChanged'];
}

export interface PositionBlockers extends PoPositionBlockersService {
  snapshot(): Promise<{
    readonly legacyCoverage: Awaited<ReturnType<PoLegacyBlockerSourceService['open']>>['coverage'];
    readonly records: Awaited<ReturnType<PoPositionBlockersService['open']>>;
  }>;
}
