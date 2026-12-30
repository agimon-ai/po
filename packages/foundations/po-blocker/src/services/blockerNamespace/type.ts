import type { PoBlockerOrigin, PoOperationalBlockersService } from '@agimon-ai/po-core/hubChannel';

import type { VerifyLink } from '../blockerAuthority';
export interface BlockerNamespaceOptions {
  readonly sessionId: string;
  verifyLink?: VerifyLink;
  origin(): PoBlockerOrigin;
  service(): PoOperationalBlockersService | undefined;
  assertAvailable(): void;
}
