import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { CalendarJson } from '../types/calendar';

/** Provider-owned service for session-scoped recurring-loop launchers. */
export const PO_LOOP_LAUNCHERS_SERVICE = 'po/loop-launchers';

export interface LoopLaunchRequest {
  readonly instanceId: string;
  readonly signal: AbortSignal;
  readonly input?: Readonly<Record<string, unknown>>;
  /** False for agent calls: a launcher must never open an operator dialog. */
  readonly interactive?: boolean;
}

export interface StoppableLoop {
  readonly instanceId: string;
  readonly label?: string;
  readonly detail?: string;
  stop(reason?: string): void | Promise<void>;
  /** Notify the registry when live label or detail values change. */
  subscribe?(listener: () => void): () => void;
}

export interface LoopLauncherSummary {
  readonly id: string;
  readonly source: string;
  readonly label: string;
  readonly description?: string;
  /** JSON Schema for non-interactive launch configuration, validated by the launcher. */
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  /** JSON Schema for Calendar action input. Falls back to inputSchema. */
  readonly actionInputSchema?: Readonly<Record<string, unknown>>;
  /** True when the launcher can run once as a Calendar action. */
  readonly supportsActions?: boolean;
}

export interface LoopInstanceSnapshot {
  readonly instanceId: string;
  readonly launcherId: string;
  readonly launcherLabel: string;
  readonly label?: string;
  readonly detail?: string;
  readonly state: 'starting' | 'running' | 'stopping';
  readonly startedAt?: string;
}

/** One Calendar fire of a plugin action. */
export interface CalendarActionExecution {
  readonly eventId: string;
  readonly occurrenceId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

export interface CalendarActionResult {
  readonly summary?: string;
}

export interface LoopLauncherDefinition extends LoopLauncherSummary {
  launch(request: LoopLaunchRequest): Promise<StoppableLoop | undefined>;
  validate?(input: Readonly<Record<string, CalendarJson>>): void | Promise<void>;
  /** Resolves once the plugin's own work for this fire has finished. Never starts a repeating timer. */
  runOnce?(
    input: Readonly<Record<string, CalendarJson>>,
    execution: CalendarActionExecution,
  ): Promise<CalendarActionResult>;
}

export interface LoopLauncherRegistration {
  readonly id: string;
  readonly generation: string;
  dispose(reason?: string): Promise<void>;
}

/** Direct registrar/control seam provided by Calendar. */
export interface PoLoopLaunchersService {
  readonly generation: string;
  register(definition: LoopLauncherDefinition): LoopLauncherRegistration;
  listLaunchers(): readonly LoopLauncherSummary[];
  /** Checks Calendar action input against the launcher's schema and its own validate. */
  validateAction(launcherId: string, input: Readonly<Record<string, CalendarJson>>): Promise<void>;
  runOnce(
    launcherId: string,
    input: Readonly<Record<string, CalendarJson>>,
    execution: CalendarActionExecution,
  ): Promise<CalendarActionResult>;
  listInstances(): readonly LoopInstanceSnapshot[];
  subscribe(listener: () => void): () => void;
  launch(
    launcherId: string,
    options?: {
      instanceId?: string;
      input?: Readonly<Record<string, unknown>>;
      interactive?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<LoopInstanceSnapshot | undefined>;
  stop(instanceId: string, reason?: string): Promise<boolean>;
  stopAll(reason?: string): Promise<void>;
  dispose(reason?: string): Promise<void>;
}

export const PO_LOOP_LAUNCHERS_CONTRACT = defineServiceContract<PoLoopLaunchersService>()(PO_LOOP_LAUNCHERS_SERVICE, {
  scope: 'session',
  description: 'Register recurring-loop launchers and Calendar actions, and start or stop their instances.',
});
