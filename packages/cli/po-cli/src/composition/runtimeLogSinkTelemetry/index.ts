import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { toEffectLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { ServerTelemetry } from '@agimon-ai/po-core/serverTelemetry';
import type { PoTelemetryOptions } from '@agimon-ai/po-core/telemetry';
import { Context, Effect, Logger, References } from 'effect';

const MAX_PENDING_EVENTS = 64;
const SERVICE_NAME = 'po';
const PACKAGE_NAME = '@agimon-ai/po';

export const HARNESS_EVENT = {
  cliFailed: 'po_pi.cli_failed',
  contextBuildFailed: 'po_pi.context_build_failed',
  resourceCollectionFailed: 'po_pi.resource_collection_failed',
  configLoadFailed: 'po_pi.config_load_failed',
  launchFailed: 'po_pi.launch_failed',
  compatibilityLaunchFailed: 'po_pi.compatibility_launch_failed',
  harnessStateParseFailed: 'po_pi.harness_state_parse_failed',
  hookFailed: 'po_pi.hook_failed',
  hookRegistryReadFailed: 'po_pi.hook_registry_read_failed',
  personaReadFailed: 'po_pi.persona_read_failed',
  styleSystemRenderFailed: 'po_pi.style_system_render_failed',
  presetUnavailable: 'po_pi.preset_unavailable',
  profileLoadFailed: 'po_pi.profile_load_failed',
  launchCompleted: 'po_pi.launch_completed',
  projectTrustResolved: 'po_pi.project_trust_resolved',
  presetSwitched: 'po_pi.preset_switched',
  profileApplied: 'po_pi.profile_applied',
} as const;

export type HarnessEventName = (typeof HARNESS_EVENT)[keyof typeof HARNESS_EVENT];
export type HarnessEventAttributes = Record<string, string | number | boolean>;
export type HarnessErrorSink = (event: HarnessEventName, error: unknown, attributes?: HarnessEventAttributes) => void;

export interface HarnessFailureReporter {
  error: HarnessErrorSink;
  warn: HarnessErrorSink;
}

export interface HarnessTelemetryOptions {
  cwd?: string;
  workspaceRoot?: string;
  env?: Record<string, string | undefined>;
  telemetryFactory?: NonNullable<PoTelemetryOptions['telemetryFactory']>;
  warn?: (message: string) => void;
  host?: PoHostTelemetryService;
  minimumLogLevel?: PoLogLevel;
  /** Run startup callbacks before loading the telemetry backend. */
  deferSpans?: boolean;
}

export interface HarnessTelemetry {
  recordError(event: HarnessEventName, error: unknown, attributes?: HarnessEventAttributes): Promise<void>;
  recordWarning(event: HarnessEventName, error: unknown, attributes?: HarnessEventAttributes): Promise<void>;
  recordEvent(event: HarnessEventName, attributes?: HarnessEventAttributes): Promise<void>;
  runInSpan<T>(name: string, attributes: HarnessEventAttributes, callback: () => Promise<T>): Promise<T>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createHarnessTelemetry(options: HarnessTelemetryOptions = {}): HarnessTelemetry {
  let telemetryPromise: Promise<ServerTelemetry> | undefined;
  const pendingEvents: Array<{ event: HarnessEventName; attributes?: HarnessEventAttributes }> = [];
  let pendingEventDropReported = false;
  const telemetry = (): Promise<ServerTelemetry> => {
    telemetryPromise ??= options.host
      ? import('@agimon-ai/po-core/serverTelemetry').then(({ createServerTelemetry }) =>
          createServerTelemetry({
            ...options,
            serviceName: SERVICE_NAME,
            ...(options.minimumLogLevel === undefined ? {} : { minimumLogLevel: options.minimumLogLevel }),
          }),
        )
      : import('@agimon-ai/po-core/telemetry').then(({ createPoTelemetry }) =>
          createPoTelemetry({
            serviceName: SERVICE_NAME,
            packageName: PACKAGE_NAME,
            cwd: options.cwd,
            workspaceRoot: options.workspaceRoot,
            env: options.env,
            telemetryFactory: options.telemetryFactory,
            warn: options.warn,
            ...(options.minimumLogLevel === undefined ? {} : { minimumLogLevel: options.minimumLogLevel }),
            enableLogs: true,
            enableTraces: true,
          }),
        );
    return telemetryPromise;
  };
  const drainEvents = async (loaded: ServerTelemetry): Promise<void> => {
    for (const pending of pendingEvents.splice(0)) {
      await loaded.recordEvent(pending.event, pending.attributes);
    }
  };
  return {
    recordError: async (event, error, attributes) => {
      const loaded = await telemetry();
      await drainEvents(loaded);
      await loaded.recordError(event, error, attributes);
    },
    recordWarning: async (event, error, attributes) => {
      const loaded = await telemetry();
      await drainEvents(loaded);
      await loaded.recordWarning(event, error, attributes);
    },
    recordEvent: async (event, attributes) => {
      if (options.deferSpans && !telemetryPromise) {
        if (pendingEvents.length < MAX_PENDING_EVENTS) pendingEvents.push({ event, attributes });
        else if (!pendingEventDropReported) {
          pendingEventDropReported = true;
          const message = 'Po telemetry deferred event limit reached; later events were dropped.';
          const emitWarning = (text: string): void => {
            const minLevel = options.host?.minimumLogLevel ?? options.minimumLogLevel ?? 'info';
            const context = Context.make(References.MinimumLogLevel, toEffectLogLevel(minLevel));
            const effect = Effect.logWarning(text);
            Effect.runSyncWith(context)(
              options.host
                ? effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([options.host.logger])))
                : effect,
            );
          };
          if (options.warn) {
            try {
              options.warn(message);
            } catch {
              // Do not include the callback's error: it can contain private startup data.
              emitWarning(`${message} The configured warning callback failed.`);
            }
          } else {
            emitWarning(message);
          }
        }
        return;
      }
      await (await telemetry()).recordEvent(event, attributes);
    },
    runInSpan: (name, attributes, callback) => {
      // The launcher opts into this path for pre-spawn preparation. Lifecycle
      // events remain buffered until flush; failures still initialize the real
      // sink immediately so diagnostics are not lost.
      if (options.deferSpans && !telemetryPromise) return callback();
      return telemetry().then((loaded) => loaded.runInSpan(name, attributes, callback));
    },
    flush: async () => {
      if (!telemetryPromise && pendingEvents.length === 0) return;
      const loaded = await telemetry();
      await drainEvents(loaded);
      await loaded.flush();
    },
    shutdown: async () => {
      if (!telemetryPromise && pendingEvents.length === 0) return;
      const loaded = await telemetry();
      await drainEvents(loaded);
      if (!options.host) await loaded.shutdown();
    },
  };
}

export function toFailureReporter(telemetry: HarnessTelemetry): HarnessFailureReporter {
  return {
    error: (event, error, attributes) => void telemetry.recordError(event, error, attributes),
    warn: (event, error, attributes) => void telemetry.recordWarning(event, error, attributes),
  };
}
