import type { PoLangService } from '@agimon-ai/po-core/locale';
import type { PoSpaceCaller } from '@agimon-ai/po-core/platform';
import type { AuditTrailService } from '@agimon-ai/po-core/serverPlugin';

import type { ArtifactStorage } from '../artifacts/type';

export interface ArtifactNamespaceOptions {
  readonly sessionId: string;
  readonly translate?: (key: string, fallback: string, vars?: Parameters<PoLangService['t']>[3]) => string;
  readonly root: string;
  readonly storage: ArtifactStorage;
  /** Who the session acts for in spaces: the person who started it, or the host's owner. */
  readonly caller: PoSpaceCaller;
  readonly auditTrail?: () => AuditTrailService | undefined;
  assertAvailable(): void;
}
