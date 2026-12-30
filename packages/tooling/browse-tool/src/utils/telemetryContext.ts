/**
 * Telemetry context
 *
 * Request-scoped agent and workflow identity for log attribution.
 *
 * One browse-tool HTTP daemon is shared by every agent on the machine, and it is
 * spawned by whichever agent happened to start it first. Its OTLP exporter bakes
 * that agent's `AGENT_SESSION_ID` / `WORKFLOW_*` env into static export headers,
 * so without this module every record the daemon emits is attributed to the
 * first agent, no matter who made the request.
 *
 * The fix is to carry identity per request instead: clients send it as headers,
 * the HTTP layer makes it ambient through AsyncLocalStorage, and TelemetryService
 * attaches it to each record as attributes. log-sink prefers record attributes
 * over transport headers (`entry.* ?? enrichment.*`), so the correct identity
 * wins over the daemon's stale headers with no change on the log-sink side.
 *
 * Header and attribute names deliberately match the ones log-sink already reads,
 * so there is a single vocabulary across both packages.
 */

import type { AsyncContextCarrier, AsyncContextService } from '../types/index.js';

interface FieldSpec {
  /** HTTP header carrying this field from the client to the HTTP runtime. */
  readonly header: string;
  /** Env vars a client reads it from, in precedence order. */
  readonly env: readonly string[];
  /** OTel log-record attribute log-sink extracts it from. */
  readonly attribute: string;
}

const FIELDS = {
  agentSessionId: {
    header: 'x-agent-session-id',
    env: ['AGENT_SESSION_ID'],
    attribute: 'agent.session.id',
  },
  parentAgentSessionId: {
    header: 'x-agent-parent-session-id',
    env: ['AGENT_PARENT_SESSION_ID', 'PARENT_AGENT_SESSION_ID'],
    attribute: 'agent.parent_session.id',
  },
  agentName: {
    header: 'x-agent',
    env: ['AGENT_NAME', 'OTEL_SERVICE_NAME'],
    attribute: 'agent.name',
  },
  workflowRunId: {
    header: 'x-workflow-run-id',
    env: ['WORKFLOW_RUN_ID'],
    attribute: 'workflow.run.id',
  },
  workflowRunKey: {
    header: 'x-workflow-run-key',
    env: ['WORKFLOW_RUN_KEY'],
    attribute: 'workflow.run.key',
  },
  workflowId: {
    header: 'x-workflow-id',
    env: ['WORKFLOW_ID'],
    attribute: 'workflow.id',
  },
  workflowName: {
    header: 'x-workflow-name',
    env: ['WORKFLOW_NAME'],
    attribute: 'workflow.name',
  },
  workflowWorkspace: {
    header: 'x-workflow-workspace',
    env: ['WORKFLOW_WORKSPACE'],
    attribute: 'workflow.workspace',
  },
  workflowJobId: {
    header: 'x-workflow-job-id',
    env: ['WORKFLOW_JOB_ID'],
    attribute: 'workflow.job.id',
  },
  workflowJobName: {
    header: 'x-workflow-job-name',
    env: ['WORKFLOW_JOB_NAME'],
    attribute: 'workflow.job.name',
  },
  workflowStepName: {
    header: 'x-workflow-step-name',
    env: ['WORKFLOW_STEP_NAME'],
    attribute: 'workflow.step.name',
  },
  workflowPhase: {
    header: 'x-workflow-phase',
    env: ['WORKFLOW_PHASE'],
    attribute: 'workflow.phase',
  },
} as const satisfies Record<string, FieldSpec>;

type FieldKey = keyof typeof FIELDS;

const FIELD_KEYS = Object.keys(FIELDS) as FieldKey[];

export type TelemetryContext = Partial<Record<FieldKey, string>>;

/** Header names this module reads and writes, for CORS allow-lists and tests. */
export const TELEMETRY_HEADERS: readonly string[] = FIELD_KEYS.map((key) => FIELDS[key].header);

let boundTelemetryAsyncContext: AsyncContextService | undefined;
let telemetryStorage: AsyncContextCarrier<TelemetryContext> | undefined;

/** Bind telemetry context storage to the host AsyncContext service. */
export function bindTelemetryAsyncContext(asyncContext: AsyncContextService): void {
  if (telemetryStorage && boundTelemetryAsyncContext === asyncContext) return;
  boundTelemetryAsyncContext = asyncContext;
  telemetryStorage = asyncContext.create<TelemetryContext>();
}

/** Strips control characters that would make a value invalid as a header. */
function sanitize(value: string): string {
  return Array.from(value)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .trim();
}

function isEmpty(context: TelemetryContext): boolean {
  return FIELD_KEYS.every((key) => !context[key]);
}

/**
 * Runs `fn` with `context` as the ambient telemetry identity. An empty context
 * runs unscoped, so requests without identity headers stay unattributed rather
 * than inheriting someone else's.
 */
export function runWithTelemetryContext<T>(context: TelemetryContext | undefined, fn: () => T): T {
  if (!context || isEmpty(context)) {
    return fn();
  }
  if (!telemetryStorage) {
    throw new Error('runWithTelemetryContext requires AsyncContext to be bound from composition.');
  }
  return telemetryStorage.run(context, fn);
}

/** Returns the ambient telemetry context for the current async scope, if any. */
export function getCurrentTelemetryContext(): TelemetryContext | undefined {
  return telemetryStorage?.current();
}

/**
 * Env vars that identify a single agent launch. The shared daemon must not
 * inherit these: its OTLP exporter would bake the spawning agent's identity into
 * every export header, misattributing every other agent's requests.
 */
const AGENT_IDENTITY_ENV: readonly string[] = [
  ...new Set([...FIELD_KEYS.flatMap((key) => [...FIELDS[key].env]), 'ELICITATION_SESSION_ID']),
  // OTEL_SERVICE_NAME is read as an agent-name fallback, but it also names this
  // daemon's own service. Left in place deliberately.
].filter((name) => name !== 'OTEL_SERVICE_NAME');

/**
 * Copies `env` without the agent-identity vars. Use when spawning the shared
 * daemon so its logs are unattributed rather than wrongly attributed; identity
 * reaches it per request via headers instead.
 */
export function withoutAgentIdentity(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = { ...env };
  for (const name of AGENT_IDENTITY_ENV) {
    delete copy[name];
  }
  return copy;
}

/** Builds a context from a client process's env. Used on the client side only. */
export function resolveTelemetryContextFromEnv(
  env: Readonly<Record<string, string | undefined>> = {},
): TelemetryContext {
  const context: TelemetryContext = {};
  for (const key of FIELD_KEYS) {
    for (const name of FIELDS[key].env) {
      const raw = env[name];
      if (raw && sanitize(raw).length > 0) {
        context[key] = sanitize(raw);
        break;
      }
    }
  }
  return context;
}

/** Serialises a context to request headers. Empty fields are omitted. */
export function telemetryContextToHeaders(context: TelemetryContext): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const key of FIELD_KEYS) {
    const value = context[key];
    if (value) {
      headers[FIELDS[key].header] = value;
    }
  }
  return headers;
}

/** Reads a context back out of request headers. */
export function telemetryContextFromHeaders(getHeader: (name: string) => string | undefined): TelemetryContext {
  const context: TelemetryContext = {};
  for (const key of FIELD_KEYS) {
    const raw = getHeader(FIELDS[key].header);
    if (raw && sanitize(raw).length > 0) {
      context[key] = sanitize(raw);
    }
  }
  return context;
}

/**
 * Maps a context to the OTel attribute names log-sink extracts. Pass the ambient
 * context to attach identity to a record; an absent context yields no attributes.
 */
export function telemetryContextToAttributes(context: TelemetryContext | undefined): Record<string, string> {
  if (!context) {
    return {};
  }
  const attributes: Record<string, string> = {};
  for (const key of FIELD_KEYS) {
    const value = context[key];
    if (value) {
      attributes[FIELDS[key].attribute] = value;
    }
  }
  return attributes;
}
