import type { PoBlockerOrigin, PoOperationalBlockersService } from '@agimon-ai/po-core/hubChannel';
export interface ProjectionAccess {
  origin(): PoBlockerOrigin;
  service(): Pick<PoOperationalBlockersService, 'list'> | undefined;
}
