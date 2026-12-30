import type { HeadlessPiExtensionsInput } from '@agimon-ai/po-core/piExtensionSupport';
import type {
  createEventBus,
  LoadExtensionsResult,
  ModelRuntime,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';

import type { PiExtensionFiles } from './providerExtensions';

/**
 * Pi native extensions are session lifetime. They contribute tools once and are never
 * retracted, so they are merged at the harness apply boundary rather than contributed to the
 * headless kernel, whose active layers come solely from server bundle candidates and would
 * drop any owner that is not a declared server package.
 *
 * Their event handlers are a second surface. Pi drives them from an interactive
 * AgentSession this server does not run, so the handful the harness can speak to
 * faithfully are bridged here: the two agent-loop notifications an extension needs
 * to observe a turn, and the three hooks that let one shape or replace context.
 * Everything else stays undelivered rather than being approximated.
 */
export interface PiExtensionHostOptions extends HeadlessPiExtensionsInput {
  readonly cwd: string;
  readonly agentDir: string;
  readonly models: ModelRuntime;
  /** Backs Pi's `getSettings()`. */
  readonly settings: SettingsManager;
  /** Reads skill bodies through the composition root's admitted filesystem. */
  readonly files: PiExtensionFiles;
  /**
   * Extensions already loaded by `preloadPiExtensions`, or undefined when this worktree
   * contributes none. Reused rather than re-discovered so each factory runs exactly once.
   */
  readonly preload: (LoadExtensionsResult & { readonly events?: ReturnType<typeof createEventBus> }) | undefined;
}
