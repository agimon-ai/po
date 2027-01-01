import { Result, Schema } from 'effect';

import { defineServerQuery, defineServiceContract } from './serverScope';

/** Provider-owned service for caller-authored notification requests. */
export const PO_NOTIFICATION_SERVICE = 'po/notification';
/** Custom session entry type used to publish normalized notification data. */
export const PO_NOTIFICATION_ENTRY_TYPE = 'po-notification';
export const PO_NOTIFICATION_ENTRY_VERSION = 1 as const;
export const MAX_PO_NOTIFICATION_TITLE_CHARACTERS = 128;
export const MAX_PO_NOTIFICATION_SUBTITLE_CHARACTERS = 256;
export const MAX_PO_NOTIFICATION_BODY_CHARACTERS = 4_096;

export const PoNotificationLevelSchema = Schema.Literals(['info', 'warning', 'error']);
export type PoNotificationLevel = typeof PoNotificationLevelSchema.Type;

/** The person must act on this notice; the host may push it to paired devices. Other notices stay in-app. */
const PoNotificationAttentionSchema = Schema.optional(Schema.Literal(true));

/**
 * What the notice is about, such as `{ kind: 'approval', id }`, so consumers can match it without reading
 * its text, which may be translated.
 */
const PoNotificationRefSchema = Schema.optional(
  Schema.Struct({
    kind: Schema.String.check(Schema.isBetweenCodePoints(1, 64)),
    id: Schema.String.check(Schema.isBetweenCodePoints(1, 256)),
  }),
);

/** `ref.kind` of the attention notice the idle check sends when a settled session waits for the person. */
export const PO_IDLE_FEEDBACK_REF_KIND = 'idle-feedback';
export const PO_IDLE_NOTICE_INVALIDATED_FRAME = 'idle_notice_invalidated';

/** Read the exact idle ref ID from a live hub invalidation. */
export function invalidatedIdleNoticeId(frame: Readonly<Record<string, unknown>>): string | undefined {
  if (frame.type !== PO_IDLE_NOTICE_INVALIDATED_FRAME) return undefined;
  const ref = Result.getOrUndefined(
    Schema.decodeUnknownResult(PoNotificationRefSchema, { onExcessProperty: 'error' })(frame.ref),
  );
  return ref?.kind === PO_IDLE_FEEDBACK_REF_KIND ? ref.id : undefined;
}
/** `ref.kind` of an approval request notice. */
export const PO_APPROVAL_REF_KIND = 'approval';
/** `ref.kind` of a durable user-feedback card notice. */
export const PO_FEEDBACK_REF_KIND = 'feedback';

export type PoNotificationRef = NonNullable<typeof PoNotificationRefSchema.Type>;

export type PoNotificationAlertCategory = 'approvals' | 'input' | 'finished' | 'none';

export type PoNotificationAlertInput =
  | {
      readonly source: 'entry';
      readonly entry:
        | Pick<PoNotificationEntryData, 'attention' | 'ref'>
        | Pick<PoNotificationRequest, 'attention' | 'ref'>;
    }
  | {
      readonly source: 'dialog';
      readonly eligible?: boolean;
    }
  | {
      readonly source: 'finished';
    };

/**
 * Classifies a notification event into an alert category without inspecting translated text.
 * Journaled entries MUST have `attention === true` to alert; non-attention entries always return `'none'`.
 */
export function classifyNotificationAlert(input: PoNotificationAlertInput): PoNotificationAlertCategory {
  if (input.source === 'finished') return 'finished';
  if (input.source === 'dialog') return input.eligible === false ? 'none' : 'input';
  if (input.entry.attention !== true) return 'none';
  return input.entry.ref?.kind === PO_APPROVAL_REF_KIND ? 'approvals' : 'input';
}

/** Deterministic host-issued event key for a journaled `po-notification` entry. */
export function notificationEntryEventKey(sessionId: string, entryId: string): string {
  return `entry:${sessionId}:${entryId}`;
}

/** Deterministic host-issued event key for an active `extension_ui_request` dialog. */
export function notificationDialogEventKey(sessionId: string, dialogId: string): string {
  return `dialog:${sessionId}:${dialogId}`;
}

/** Deterministic host-issued event key for a settled session completion run. */
export function notificationFinishedEventKey(sessionId: string, run: number): string {
  return `finished:${sessionId}:${run}`;
}

/** Optional delivery-time copy; rendered fields remain for older consumers. */
const PoNotificationMessageSchema = Schema.Struct({
  key: Schema.String.check(Schema.isBetweenCodePoints(1, 256)),
  fallback: Schema.String.check(Schema.isBetweenCodePoints(1, MAX_PO_NOTIFICATION_BODY_CHARACTERS)),
  vars: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.String.check(Schema.isMaxCodePoints(MAX_PO_NOTIFICATION_BODY_CHARACTERS)),
    ).check(Schema.isMaxProperties(16)),
  ),
});
const PoNotificationLocalizationSchema = Schema.optional(
  Schema.Struct({
    title: Schema.optional(PoNotificationMessageSchema),
    body: Schema.optional(PoNotificationMessageSchema),
  }),
);

export const PoNotificationRequestSchema = Schema.Struct({
  title: Schema.optional(Schema.String.check(Schema.isBetweenCodePoints(1, MAX_PO_NOTIFICATION_TITLE_CHARACTERS))),
  subtitle: Schema.optional(
    Schema.String.check(Schema.isBetweenCodePoints(1, MAX_PO_NOTIFICATION_SUBTITLE_CHARACTERS)),
  ),
  body: Schema.String.check(Schema.isBetweenCodePoints(1, MAX_PO_NOTIFICATION_BODY_CHARACTERS)),
  level: Schema.optional(PoNotificationLevelSchema),
  attention: PoNotificationAttentionSchema,
  ref: PoNotificationRefSchema,
  localization: PoNotificationLocalizationSchema,
});
export type PoNotificationRequest = typeof PoNotificationRequestSchema.Type;

const NormalizablePoNotificationRequestSchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  subtitle: Schema.optional(Schema.String),
  body: Schema.String,
  level: Schema.optional(PoNotificationLevelSchema),
  attention: PoNotificationAttentionSchema,
  ref: PoNotificationRefSchema,
  localization: PoNotificationLocalizationSchema,
});

export const PoNotificationEntryDataSchema = Schema.Struct({
  version: Schema.Literal(PO_NOTIFICATION_ENTRY_VERSION),
  title: Schema.String.check(Schema.isMaxCodePoints(MAX_PO_NOTIFICATION_TITLE_CHARACTERS)),
  subtitle: Schema.String.check(Schema.isMaxCodePoints(MAX_PO_NOTIFICATION_SUBTITLE_CHARACTERS)),
  body: Schema.String.check(Schema.isBetweenCodePoints(1, MAX_PO_NOTIFICATION_BODY_CHARACTERS)),
  level: PoNotificationLevelSchema,
  attention: PoNotificationAttentionSchema,
  ref: PoNotificationRefSchema,
  /** Creation time in epoch ms: the journal record has no clock, so the transcript places the notice by this. */
  timestamp: Schema.optional(Schema.Finite),
});
export type PoNotificationEntryData = typeof PoNotificationEntryDataSchema.Type;

/** Generic outbound notification seam. The provider owns delivery and lifecycle. */
export interface PoNotificationService {
  readonly generation: string;
  request(request: PoNotificationRequest): void | Promise<void>;
}

// No provider binds po/notification yet; session scope inferred from its caller-per-session requests.
export const PO_NOTIFICATION_CONTRACT = defineServiceContract<PoNotificationService>()(PO_NOTIFICATION_SERVICE, {
  scope: 'session',
  description: 'Send caller-authored notifications to the person through the active notification provider.',
});

function replaceControlCharacters(text: string): string {
  return Array.from(text, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f) ? ' ' : character;
  }).join('');
}

function normalizeText(text: string, maximum: number): string | undefined {
  const normalized = replaceControlCharacters(text).replace(/\s+/gu, ' ').trim();
  if (!normalized) return undefined;

  let truncated = '';
  for (const character of normalized) {
    if (truncated.length + character.length > maximum) break;
    truncated += character;
  }
  return truncated;
}

/** Normalize caller-owned notification text into a validated request. */
export function normalizePoNotificationRequest(input: unknown): PoNotificationRequest | undefined {
  const request = Result.getOrUndefined(
    Schema.decodeUnknownResult(NormalizablePoNotificationRequestSchema, { onExcessProperty: 'error' })(input),
  );
  if (!request) return undefined;

  const body = normalizeText(request.body, MAX_PO_NOTIFICATION_BODY_CHARACTERS);
  if (!body) return undefined;
  const title = request.title && normalizeText(request.title, MAX_PO_NOTIFICATION_TITLE_CHARACTERS);
  const subtitle = request.subtitle && normalizeText(request.subtitle, MAX_PO_NOTIFICATION_SUBTITLE_CHARACTERS);
  const normalized = {
    body,
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(request.level ? { level: request.level } : {}),
    ...(request.attention ? { attention: true as const } : {}),
    ...(request.ref ? { ref: { kind: request.ref.kind, id: request.ref.id } } : {}),
    ...(request.localization ? { localization: structuredClone(request.localization) } : {}),
  };
  return Object.freeze(normalized);
}

/** Builds normalized, versioned data for a Po notification session entry. */
export function createPoNotificationEntryData(request: unknown): PoNotificationEntryData | undefined {
  const normalized = normalizePoNotificationRequest(request);
  if (!normalized) return undefined;
  return Object.freeze({
    version: PO_NOTIFICATION_ENTRY_VERSION,
    title: normalized.title ?? '',
    subtitle: normalized.subtitle ?? '',
    body: normalized.body,
    level: normalized.level ?? 'info',
    ...(normalized.attention ? { attention: true as const } : {}),
    ...(normalized.ref ? { ref: normalized.ref } : {}),
    timestamp: Date.now(),
  });
}

export function isPoNotificationRequest(value: unknown): value is PoNotificationRequest {
  return Result.isSuccess(
    Schema.decodeUnknownResult(PoNotificationRequestSchema, { onExcessProperty: 'error' })(value),
  );
}

export function isPoNotificationEntryData(value: unknown): value is PoNotificationEntryData {
  return Result.isSuccess(
    Schema.decodeUnknownResult(PoNotificationEntryDataSchema, { onExcessProperty: 'error' })(value),
  );
}

/** Session-local, read-only evidence. No assistant-authored text is forwarded to alerts. */
export interface PoStallEvidence {
  readonly kind: 'overdue' | 'escalated';
  readonly entityId: string;
  readonly revision: string;
}
export const stallEvidenceQuery = (source: 'po-task' | 'po-blocker') =>
  defineServerQuery<number, () => Promise<readonly PoStallEvidence[]>>('po/notification/stalls/' + source);
