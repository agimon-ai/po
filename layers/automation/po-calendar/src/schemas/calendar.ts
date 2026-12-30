import { PoWorkflowDefinitionRefSchema, PoWorkflowRunRefSchema } from '@agimon-ai/po-core/workflow';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

import {
  MIN_INTERVAL_SECONDS,
  MAX_RANDOM_DELAY_SECONDS,
  MAX_INTERVAL_SECONDS,
  MAX_CALENDAR_PROMPT_LENGTH,
  MAX_CALENDAR_JSON_BYTES,
  MAX_CALENDAR_JSON_DEPTH,
  MAX_CALENDAR_SUMMARY_LENGTH,
  CALENDAR_LOCAL_TIME_PATTERN,
} from '../constants/calendar';
import type { CalendarEventDraft, CalendarEventInput, CalendarEventPatch } from '../types/calendar';

const id = Type.String({ minLength: 1, maxLength: 256 });
const name = Type.String({ minLength: 1, maxLength: 128 });
export const CalendarOwnerSchema = Type.Union([
  Type.Object(
    {
      level: Type.Literal('global'),
      principal: Type.Optional(Type.Object({ issuer: id, subject: id }, { additionalProperties: false })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { level: Type.Literal('workspace'), workspaceId: id, hostId: Type.Optional(id) },
    { additionalProperties: false },
  ),
  Type.Object(
    { level: Type.Literal('session'), workspaceId: id, sessionId: id, hostId: Type.Optional(id) },
    { additionalProperties: false },
  ),
]);
export const CalendarCreatorSchema = Type.Object(
  {
    hostId: id,
    workspaceId: Type.Optional(id),
    sessionId: id,
    profile: Type.Optional(name),
    personKey: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$' })),
  },
  { additionalProperties: false },
);
const epochMs = Type.Integer({ minimum: 0, maximum: 8640000000000000 });
const cronExpr = Type.String({ minLength: 1, maxLength: 256 });
const randomDelaySeconds = Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_RANDOM_DELAY_SECONDS }));
const IntervalScheduleSchema = Type.Object(
  {
    kind: Type.Literal('interval'),
    seconds: Type.Integer({ minimum: MIN_INTERVAL_SECONDS, maximum: MAX_INTERVAL_SECONDS }),
    randomDelaySeconds,
  },
  { additionalProperties: false },
);
/** The stored form: an instant and the zone it was meant in. */
export const CalendarScheduleSchema = Type.Union([
  Type.Object({ kind: Type.Literal('once'), at: epochMs, tz: id, randomDelaySeconds }, { additionalProperties: false }),
  IntervalScheduleSchema,
  Type.Object(
    { kind: Type.Literal('cron'), expr: cronExpr, tz: id, randomDelaySeconds },
    { additionalProperties: false },
  ),
]);
/**
 * What an agent may write. `tz` defaults to the person's zone, and `once.at` may be wall-clock time in that zone,
 * which Calendar turns into the stored instant.
 */
export const CalendarScheduleInputSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('once'),
      at: Type.Union([epochMs, Type.String({ pattern: CALENDAR_LOCAL_TIME_PATTERN })]),
      tz: Type.Optional(id),
      randomDelaySeconds,
    },
    { additionalProperties: false },
  ),
  IntervalScheduleSchema,
  Type.Object(
    { kind: Type.Literal('cron'), expr: cronExpr, tz: Type.Optional(id), randomDelaySeconds },
    { additionalProperties: false },
  ),
]);
export const CalendarTargetSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('newSession'),
      workspaceId: id,
      cwd: Type.String({ minLength: 1 }),
      hostId: Type.Optional(id),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal('existingSession'), sessionId: id, hostId: Type.Optional(id) },
    { additionalProperties: false },
  ),
]);
export const CalendarAssignmentSchema = Type.Object(
  {
    profile: Type.Optional(name),
    domains: Type.Optional(Type.Array(name, { maxItems: 32 })),
    preset: Type.Optional(name),
    modes: Type.Optional(Type.Array(name, { maxItems: 32 })),
  },
  { additionalProperties: false },
);
export const CalendarWorkflowSchema = Type.Object(
  {
    key: Type.String({ minLength: 1, maxLength: 512 }),
    inputs: Type.Optional(
      Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.String({ maxLength: 8192 }), {
        maxProperties: 64,
      }),
    ),
    prompt: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_CALENDAR_PROMPT_LENGTH })),
  },
  { additionalProperties: false },
);
export const CalendarActionSchema = Type.Object(
  { launcherId: id, input: Type.Record(Type.String({ maxLength: 256 }), Type.Unknown()) },
  { additionalProperties: false },
);
export const CalendarEventSourceSchema = Type.Object(
  { packageName: Type.String({ minLength: 1, maxLength: 214 }), externalId: id },
  { additionalProperties: false },
);
export const CalendarJobLaneSchema = Type.Object(
  { securityScope: id, setupDigest: id, targetHostId: Type.Optional(id) },
  { additionalProperties: false },
);
export const CalendarCentralJobSchema = Type.Object(
  {
    origin: Type.Object(
      {
        hostId: id,
        owner: CalendarOwnerSchema,
        workspaceId: Type.Optional(id),
        principal: Type.Optional(Type.Object({ issuer: id, subject: id }, { additionalProperties: false })),
      },
      { additionalProperties: false },
    ),
    lane: CalendarJobLaneSchema,
    portable: Type.Optional(Type.Boolean()),
    pendingExpiryMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 8640000000000000 })),
    visibility: Type.Optional(Type.Union([Type.Literal('private'), Type.Literal('shared')])),
  },
  { additionalProperties: false },
);
const prompt = Type.String({ minLength: 1, maxLength: MAX_CALENDAR_PROMPT_LENGTH });
const editable = {
  centralJob: Type.Optional(CalendarCentralJobSchema),
  title: Type.String({ minLength: 1, maxLength: 256 }),
  prompt: Type.Optional(prompt),
  workflow: Type.Optional(CalendarWorkflowSchema),
  action: Type.Optional(CalendarActionSchema),
  assignment: Type.Optional(CalendarAssignmentSchema),
  schedule: CalendarScheduleSchema,
  target: CalendarTargetSchema,
};
export const CalendarEventInputSchema = Type.Object(
  { ...editable, owner: CalendarOwnerSchema, createdBy: Type.Optional(CalendarCreatorSchema) },
  { additionalProperties: false },
);
const nullable = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T) =>
  Type.Optional(Type.Union([schema, Type.Null()]));
export const CalendarEventPatchSchema = Type.Object(
  {
    title: Type.Optional(editable.title),
    prompt: nullable(prompt),
    workflow: nullable(CalendarWorkflowSchema),
    action: nullable(CalendarActionSchema),
    assignment: nullable(CalendarAssignmentSchema),
    centralJob: nullable(CalendarCentralJobSchema),
    schedule: Type.Optional(CalendarScheduleSchema),
    target: Type.Optional(CalendarTargetSchema),
    status: Type.Optional(Type.Union(['active', 'paused', 'cancelled', 'done'].map((value) => Type.Literal(value)))),
    pauseReason: Type.Optional(Type.String({ maxLength: 512 })),
  },
  { additionalProperties: false },
);
export const CalendarEventSchema = Type.Object(
  {
    ...editable,
    owner: CalendarOwnerSchema,
    createdBy: Type.Optional(CalendarCreatorSchema),
    homeHostId: id,
    assistantFollowUp: Type.Optional(Type.Literal(true)),
    id,
    revision: Type.Integer({ minimum: 1 }),
    status: Type.Union(['active', 'paused', 'cancelled', 'done'].map((value) => Type.Literal(value))),
    pauseReason: Type.Optional(Type.String()),
    source: Type.Optional(CalendarEventSourceSchema),
    peerTitleSafe: Type.Optional(Type.Literal(true)),
    nextDueAt: Type.Union([Type.Number(), Type.Null()]),
    nominalDueAt: Type.Optional(epochMs),
    createdAt: Type.Number(),
    updatedAt: Type.Number(),
  },
  { additionalProperties: false },
);
export const CalendarOccurrenceJobSchema = Type.Object(
  {
    sequence: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    enqueuedAt: epochMs,
    expiresAt: epochMs,
    idempotencyKey: id,
    lane: CalendarJobLaneSchema,
    snapshot: Type.Object({ event: CalendarEventInputSchema, digest: id }, { additionalProperties: false }),
    phase: Type.Union(
      ['pending', 'reserved', 'started', 'settled', 'expired', 'cancelled', 'unknown'].map((phase) =>
        Type.Literal(phase),
      ),
    ),
    claimantHostId: Type.Optional(id),
  },
  { additionalProperties: false },
);
export const CalendarOccurrenceSchema = Type.Object(
  {
    id,
    eventId: id,
    centralJob: Type.Optional(CalendarOccurrenceJobSchema),
    revision: Type.Integer({ minimum: 1 }),
    dueAt: Type.Number(),
    state: Type.Union(
      ['queued', 'running', 'succeeded', 'failed', 'skipped', 'interrupted', 'blocked'].map((value) =>
        Type.Literal(value),
      ),
    ),
    skippedCount: Type.Integer({ minimum: 0 }),
    skipUntil: Type.Optional(Type.Number()),
    nominalAt: Type.Optional(epochMs),
    sessionId: Type.Optional(id),
    error: Type.Optional(Type.String()),
    workflowRun: Type.Optional(PoWorkflowRunRefSchema),
    summary: Type.Optional(Type.String({ maxLength: MAX_CALENDAR_SUMMARY_LENGTH })),
    createdAt: Type.Number(),
    updatedAt: Type.Number(),
  },
  { additionalProperties: false },
);

/** True for plain JSON within Calendar's depth and size limits. Rejects non-finite numbers and class instances. */
export function isCalendarJson(value: unknown): boolean {
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > MAX_CALENDAR_JSON_DEPTH) return false;
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return true;
    if (typeof entry === 'number') return Number.isFinite(entry);
    if (Array.isArray(entry)) return entry.every((item) => visit(item, depth + 1));
    if (typeof entry !== 'object' || Object.getPrototypeOf(entry) !== Object.prototype) return false;
    return Object.values(entry).every((item) => visit(item, depth + 1));
  };
  return visit(value, 0) && new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_CALENDAR_JSON_BYTES;
}

/** Serializes with sorted object keys, so values compare structurally. */
export function canonicalCalendarJson(value: unknown): string {
  const sort = (entry: unknown): unknown =>
    Array.isArray(entry)
      ? entry.map(sort)
      : entry && typeof entry === 'object'
        ? Object.fromEntries(
            Object.entries(entry)
              .filter(([, item]) => item !== undefined)
              .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
              .map(([key, item]) => [key, sort(item)]),
          )
        : entry;
  return JSON.stringify(sort(value)) ?? 'undefined';
}
type Execution = Pick<CalendarEventDraft, 'prompt' | 'workflow' | 'action' | 'assignment' | 'target' | 'centralJob'>;
/** Checks the rules a single field schema cannot: one driver, new-session-only setup, and well-formed values. */
export function validateCalendarExecution(event: Execution): void {
  if (event.centralJob?.portable && (event.target.kind !== 'newSession' || !event.assignment?.profile))
    throw new Error('Portable jobs require a new-session target and an explicit profile.');
  const drivers = [event.prompt, event.workflow, event.action].filter((value) => value !== undefined);
  if (drivers.length !== 1) throw new Error('Give exactly one of prompt, workflow or action.');
  if (event.prompt !== undefined && !event.prompt.trim()) throw new Error('Give a non-empty prompt.');
  if ((event.workflow || event.assignment) && event.target.kind !== 'newSession')
    throw new Error('Workflows and agent assignments need a new-session target.');
  if (event.workflow && !Check(PoWorkflowDefinitionRefSchema, { source: 'repo', key: event.workflow.key }))
    throw new Error('Give a workflow key relative to the repository workflow folder.');
  if (event.action && !isCalendarJson(event.action.input))
    throw new Error('Action input must be plain JSON within Calendar limits.');
}
export function parseCalendarEventInput(value: unknown): CalendarEventInput {
  if (!Check(CalendarEventInputSchema, value) || !value.title.trim()) throw new Error('Invalid calendar event');
  validateCalendarExecution(value as CalendarEventInput);
  return value as CalendarEventInput;
}
export function parseCalendarEventPatch(value: unknown): CalendarEventPatch {
  if (!Check(CalendarEventPatchSchema, value) || (value.title !== undefined && !value.title.trim()))
    throw new Error('Invalid calendar event patch');
  return value as CalendarEventPatch;
}
/** Applies a patch: omission keeps a field, `null` removes it. Status changes are left to the caller. */
export function mergeCalendarEvent<T extends CalendarEventInput>(current: T, patch: CalendarEventPatch): T {
  const next = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as unknown as T;
}

const reservation = {
  requestId: id,
  occurrenceId: id,
  generation: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  token: id,
};
export const CalendarWorkerReceiveRequestSchema = Type.Object(
  { requestId: id, lane: CalendarJobLaneSchema },
  { additionalProperties: false },
);
export const CalendarWorkerStartRequestSchema = Type.Object(reservation, { additionalProperties: false });
const workerResult = Type.Object(
  {
    state: Type.Union(['succeeded', 'failed', 'interrupted'].map((state) => Type.Literal(state))),
    sessionId: Type.Optional(id),
    error: Type.Optional(Type.String({ maxLength: MAX_CALENDAR_SUMMARY_LENGTH })),
    summary: Type.Optional(Type.String({ maxLength: MAX_CALENDAR_SUMMARY_LENGTH })),
    workflowRun: Type.Optional(PoWorkflowRunRefSchema),
  },
  { additionalProperties: false },
);
export const CalendarWorkerSettleRequestSchema = Type.Object(
  { ...reservation, result: workerResult },
  { additionalProperties: false },
);
export const CalendarWorkerReconcileRequestSchema = Type.Object(
  { ...reservation, result: Type.Optional(workerResult) },
  { additionalProperties: false },
);
export const CalendarWorkerRequestSchema = Type.Union([
  Type.Object(
    { operation: Type.Literal('receive'), input: CalendarWorkerReceiveRequestSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { operation: Type.Literal('start'), input: CalendarWorkerStartRequestSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { operation: Type.Literal('settle'), input: CalendarWorkerSettleRequestSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { operation: Type.Literal('reconcile'), input: CalendarWorkerReconcileRequestSchema },
    { additionalProperties: false },
  ),
]);
