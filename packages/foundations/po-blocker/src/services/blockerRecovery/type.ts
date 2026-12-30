import type { PoOperationalBlocker, PoPositionsService, PoTaskRecoveryService } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type { RecoveryOwner } from '@agimon-ai/po-wake';

/** Only the host can attest this snapshot. Unknown fields are not affirmative evidence. */
export interface RecoveryRuntime extends RecoveryOwner {
  runtimeGeneration: number;
  trusted: boolean;
  participating: boolean;
  profileReady: boolean;
  revoked: boolean;
  removed: boolean;
  purged: boolean;
  archived: boolean;
  paused: boolean;
  fenced: boolean;
  authorityPartition: string;
  /** Host-attested peer delivery keys for this runtime generation, never inferred from links. */
  authorizedResumptions?: readonly string[];
}
export interface RecoveryOptions {
  database: ScopedPoDbNamespace;
  now: () => number;
  enabled: (owner: RecoveryOwner) => boolean;
  runtime: (owner: RecoveryOwner) => Promise<RecoveryRuntime | undefined>;
  positions: () => Pick<PoPositionsService, 'verifyCaller' | 'route'> | undefined;
  tasks: () => PoTaskRecoveryService | undefined;
  changed: () => void;
  onChanged: (listener: () => void) => () => void;
  random?: () => number;
}
export type VerifyTarget = (blocker: PoOperationalBlocker, owner: RecoveryOwner) => () => Promise<boolean>;
/** Deliberately unbound until an approved host pilot can supply authoritative lifecycle facts. */
export const PO_BLOCKER_PILOT_CONTRACT = defineServiceContract<Pick<RecoveryOptions, 'enabled' | 'runtime'>>()(
  'po/blocker-pilot',
  { scope: 'host', description: 'Host approval and current lifecycle snapshot for a recovery pilot cohort.' },
);
