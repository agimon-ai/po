import type { ProfileIntegrationBinding } from '@agimon-ai/po-config/profiles';

import type { ProfileEnrichmentView } from '../profileEnrichment';
import type { ProfileRuntimeSnapshot } from '../profileRuntime/type';

export interface ProfileOverlayOptions {
  readonly view: ProfileEnrichmentView;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly readLegacy?: (profileName: string) => ProfileIntegrationBinding | undefined;
  readonly hookTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly retryMs?: number;
}

export interface OverlayFlight {
  readonly key: string;
  readonly controller: AbortController;
  work: Promise<void>;
  waiters: number;
}

export interface ActiveOverlay {
  readonly key: string;
  readonly revision: string;
  readonly retryAt: number;
  readonly controller: AbortController;
  readonly effective: ProfileRuntimeSnapshot;
  readonly aliases: Readonly<Record<string, unknown>>;
  readonly legacy: boolean;
}
