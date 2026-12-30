import type { Models } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

import type { PoPiExtensionSupport } from '../../schemas/piExtensionSupport';
import type { ThinkingLevel } from '../../schemas/sessionProtocol';

/** What a composition root may replace in the Node model dependencies. */
export interface NodeModelDependencyOverrides {
  /**
   * A model runtime that is not read from `auth.json` and `models.json`, such as a contained server's gateway
   * stand-in. Project context and Pi extensions still load from the agent directory and the worktree.
   */
  readonly modelRuntime?: ModelRuntime;
  /**
   * A default model from outside the host config, such as the host's default in a contained server. It applies
   * when `models.default` is unset, or names a model this runtime does not have.
   */
  readonly defaultModel?: () => { provider: string; id: string; thinkingLevel?: ThinkingLevel } | undefined;
  /**
   * The host's own runtime, read from the same `auth.json`. A session shares it only when its agent directory and
   * provider-extension paths match the host's; otherwise it builds its own as before.
   */
  readonly hostModelRuntime?: HostModelRuntime;
  readonly piExtensionSupport?: PoPiExtensionSupport;
  /** Re-resolve the host service for each new lane. Releases remain owned by the admitting generation. */
  readonly resolvePiExtensionSupport?: () => PoPiExtensionSupport | undefined;
  /** Extra OAuth scopes requested by active Po feature plugins. */
  readonly requestedScopes?: () => readonly string[];
  /** Host-native constant-time byte comparison for Codex OAuth state verification. */
  readonly timingSafeEqual?: (left: Uint8Array, right: Uint8Array) => boolean;
}

/** A host `ModelRuntime` with the agent directory and provider-extension paths it was loaded from. */
export interface HostModelRuntime {
  readonly runtime: ModelRuntime;
  readonly agentDir: string;
  readonly extensionPaths: readonly string[];
}

/** The model runtime surface the host uses. Type-only, so the edge never loads Pi's runtime. */
export type PoModelRuntime = Models &
  Pick<
    ModelRuntime,
    | 'getModel'
    | 'getAvailableSnapshot'
    | 'hasConfiguredAuth'
    | 'isUsingSubscription'
    | 'getAuth'
    | 'setRuntimeApiKey'
    | 'getRegisteredNativeProvider'
    | 'registerNativeProvider'
    | 'registerProvider'
    | 'getRegisteredProviderConfig'
    | 'unregisterProvider'
  >;
