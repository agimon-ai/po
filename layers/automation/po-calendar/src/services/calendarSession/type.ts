import type { PoPluginCommand, PoPluginTool, PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { PoCalendarEventsService } from '../../schemas/calendarEvents';
import type { PoLoopLaunchersService } from '../../schemas/loopLaunchers';
import type { CalendarRoot } from '../calendarRoot/type';
export interface CalendarSessionRoot extends CalendarRoot {
  tools: readonly PoPluginTool[];
  command: Omit<PoPluginCommand, 'kind' | 'name'>;
}
export interface CalendarSessionState {
  /** This session's root: its scope can save events with plugin actions. */
  value: CalendarRoot;
  tools: readonly PoPluginTool[];
  command: Omit<PoPluginCommand, 'kind' | 'name'>;
  /** Provided as this session's loop-launcher and Calendar-events contracts. */
  launchers: PoLoopLaunchersService;
  events: PoCalendarEventsService;
  /** Follows the session's optional services until the returned stop runs. */
  attach(scope: Pick<PoServerScopeService, 'resolve' | 'follow'>): () => void;
  onStart(): Promise<void>;
  onDispose(): Promise<void>;
}
