import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { PoWakeRecordsService } from '../../schemas/wakeRecords';
import type { WakeDescription, WakeRecordsRead } from '../wake/type';
import type { WakePlanner } from '../wakeNamespace/type';

/** What a session's wake reads of the scope it mounted in. */
export type WakeSessionScope = Pick<PoServerScopeService, 'resolve' | 'follow'>;

export interface WakeSessionState {
  /** Every registered provider's records now, for the `/wake` command. */
  value: {
    /** Whether this session is an assistant now; wake is off for every other session. */
    isTrustedAssistant(): boolean;
    read(): Promise<WakeRecordsRead>;
    translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
    /** Plans this session's one `self` wake for `wake.schedule`. */
    plan: WakePlanner;
    /** Why this session wakes when it does, for `wakeAdmin.read` and `/wake describe`. */
    describe(): Promise<WakeDescription>;
    /** The session's `po/wake-records` implementation; records are read only while the session is an assistant. */
    records: PoWakeRecordsService;
  };
  /** Each entry attaches to the session scope and returns its cleanup. */
  services: ((scope: WakeSessionScope) => (() => void) | undefined)[];
  onDispose(): Promise<void>;
}
