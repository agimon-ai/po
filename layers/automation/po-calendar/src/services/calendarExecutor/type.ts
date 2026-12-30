import type { PoWorkflowLaunchService } from '@agimon-ai/po-core/workflow';

import type { PoLoopLaunchersService } from '../../schemas/loopLaunchers';
import type { CalendarEvent, CalendarOccurrence, CalendarOccurrencePatch } from '../../types/calendar';
import type { CalendarStore } from '../calendarStore/type';

export interface CalendarExecution {
  event: CalendarEvent;
  occurrence: CalendarOccurrence;
  signal: AbortSignal;
}
/** Runs a workflow or action fire inside its target session. Resolves to what the occurrence records. */
export interface CalendarSessionExecutor {
  run(execution: CalendarExecution): Promise<CalendarOccurrencePatch>;
}
/** Session executors keyed by session id. The global dispatcher looks one up after it creates or wakes a session. */
export interface CalendarExecutors {
  register(sessionId: string, executor: CalendarSessionExecutor): () => void;
  get(sessionId: string): CalendarSessionExecutor | undefined;
}
export interface CalendarSessionExecutorOptions {
  sessionId: string;
  store: Pick<CalendarStore, 'get' | 'getOccurrence'>;
  launchers: PoLoopLaunchersService;
  /** Read at fire time: workflow support can load after Calendar. */
  workflows: () => PoWorkflowLaunchService | undefined;
  modes: () => readonly string[];
  /** Applied selection, required when reusing an owner with explicit setup constraints. */
  selection?: () => { profile: string | null; preset: string; domains: readonly string[] } | undefined;
}
