import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';

import type { ProfileSkillStore } from '../profileSkillStore/type';

export interface ProfileSkillPublisherOptions {
  readonly invocation: typeof PoInvocation.Service;
  readonly agent: Pick<
    PoHeadlessHostService,
    'context' | 'inspectCapabilities' | 'registerResource' | 'subscribeSelection'
  > & {
    readonly awaitDispatchReady?: (options?: { signal?: AbortSignal }) => Promise<void>;
  };
  readonly store: ProfileSkillStore;
  readonly log: (message: string, error?: unknown) => void;
}

export interface ProfileSkillPublisher {
  /** Skill names this session publishes now, which a save may replace without counting as taken. */
  readonly published: () => ReadonlySet<string>;
  /**
   * Resolves once pending changes are published and the host has applied them, so the next code-mode call in
   * the same script is not refused mid-transition. Gives up quietly after a bound.
   */
  readonly settle: () => Promise<void>;
  readonly dispose: () => void;
}
