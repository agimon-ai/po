import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

export interface CacheRuntime {
  /** Tracks the session mode catalog while it is bound; the returned stop ends the tracking. */
  readonly followModes: (this: void, scope: Pick<PoServerScopeService, 'follow'>) => () => void;
  readonly events: {
    session_start: PoHeadlessHook<'session_start'>['handle'];
    message_end: PoHeadlessHook<'message_end'>['handle'];
  };
  dispose(): void;
}
