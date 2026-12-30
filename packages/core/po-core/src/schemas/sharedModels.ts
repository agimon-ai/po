import type { ProviderCapabilities, SharedModelProvider } from '@agimon-ai/po-provider';
import type { PoModelTier, PoModelTiers } from '@agimon-ai/po-provider';
import type {
  CodexBackendError,
  CodexBackendRequest,
  CodexBackendResponse,
  CodexBackendService,
} from '@agimon-ai/po-provider/chatgptAuth';

import type { PoModelSettings } from './platform';
import { defineServiceContract } from './serverScope';

/** Host facts and authenticated, same-owner gateway requests. No general plugin authority. */
export interface HostRequests {
  readonly machineName: string;
  hosts(): { hostId: string; https: boolean }[];
  fetch(
    hostId: string,
    request: { method: string; path: string; body?: string; signal?: AbortSignal },
  ): Promise<Response | undefined>;
  verify(request: Request, pathPrefix: string): Promise<{ hostId: string } | undefined>;
}

// The shared provider shapes live in @agimon-ai/po-provider; forwarded until Release C.
export type { SharedModelCall, SharedModelEntry, SharedModelEvent, SharedModelProvider } from '@agimon-ai/po-provider';

export interface SharedModels {
  register(source: () => Promise<readonly SharedModelProvider[]>): () => void;
  /** Optional lifecycle hook fired when a stored chat-provider credential is signed out on this host. */
  onProviderLogout?(listener: (providerId: string) => Promise<void> | void): () => void;
  notifyProviderLogout?(providerId: string): Promise<void>;
}

/** The host's Po-owned model defaults and pins; the composition root binds it over `config.yaml`. */
export interface ModelSettingsStore {
  read(): Promise<PoModelSettings>;
  /** `provider/id`, or undefined to clear. */
  writeDefault(reference: string | undefined): Promise<void>;
  writePinned(references: readonly string[]): Promise<void>;
  /** A thinking level, or undefined to leave it to the model. */
  writeThinking(level: string | undefined): Promise<void>;
  /** Replace every background model tier at once. Absent on stores that keep no tiers. */
  writeTiers?(tiers: PoModelTiers): Promise<void>;
  /** The tier new sessions start on, or undefined to clear. Absent on stores that keep no tiers. */
  writeDefaultTier?(tier: PoModelTier | undefined): Promise<void>;
}

export const PO_HOST_REQUESTS_CONTRACT = defineServiceContract<HostRequests>()('po/host-requests', {
  scope: 'host',
  description: 'Read host facts and verify authenticated same-owner gateway requests.',
});
export const PO_SHARED_MODELS_CONTRACT = defineServiceContract<SharedModels>()('po/shared-models', {
  scope: 'host',
  description: 'Register model sources and hear provider sign-outs on this host.',
});
export const PO_MODEL_SETTINGS_CONTRACT = defineServiceContract<ModelSettingsStore>()('po/model-settings', {
  scope: 'host',
  description: "Read and change the host's Po-owned model defaults and pins.",
});
export type { CodexBackendError, CodexBackendRequest, CodexBackendResponse, CodexBackendService };
export const PO_CODEX_BACKEND_CONTRACT = defineServiceContract<CodexBackendService>()('po/codex-backend', {
  scope: 'session',
  description: 'Send authenticated requests to the ChatGPT Codex backend without exposing OAuth credentials.',
});
export const PO_PROVIDER_CAPABILITIES_CONTRACT = defineServiceContract<ProviderCapabilities>()(
  'po/provider-capabilities',
  {
    scope: 'host',
    description: 'Register and inspect active plugin capability requests and their OAuth scopes on this host.',
  },
);
