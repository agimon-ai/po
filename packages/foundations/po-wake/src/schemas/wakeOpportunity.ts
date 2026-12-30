import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';

export const OPPORTUNITY_CARD_CATEGORY = 'proactive_opportunity' as const;
export const OPPORTUNITY_CARD_VERSION = 1 as const;
export const OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES = 64 * 1024;
export const OPPORTUNITY_RECOMMENDATION_MAX_CHARS = 280;
export const OPPORTUNITY_TIMING_RATIONALE_MAX_CHARS = 240;
export const OPPORTUNITY_SOURCE_BADGE_MAX_CHARS = 48;
export const OPPORTUNITY_MAX_SOURCE_BADGES = 6;
export const OPPORTUNITY_EVIDENCE_LABEL_MAX_CHARS = 120;
export const OPPORTUNITY_MAX_EVIDENCE_LINKS = 8;
export const OPPORTUNITY_ID_MAX_CHARS = 160;
export const OPPORTUNITY_FEEDBACK_NOTE_MAX_CHARS = 1_000;
export const OPPORTUNITY_FEEDBACK_REASON_MAX_CHARS = 320;
export const OPPORTUNITY_FEEDBACK_MAX_HISTORY = 32;

export const OPPORTUNITY_DISPOSITION_STATES = ['active', 'dismissed', 'snoozed', 'expired', 'superseded'] as const;
export type OpportunityDispositionState = (typeof OPPORTUNITY_DISPOSITION_STATES)[number];

export const OPPORTUNITY_EVIDENCE_AVAILABILITIES = ['available', 'stale', 'unavailable'] as const;
export type OpportunityEvidenceAvailability = (typeof OPPORTUNITY_EVIDENCE_AVAILABILITIES)[number];

export const OPPORTUNITY_FEEDBACK_STATES = [
  'submitted',
  'acknowledged',
  'addressed',
  'verified',
  'clarification-needed',
  'unable-to-address',
] as const;
export type WakeOpportunityFeedbackState = (typeof OPPORTUNITY_FEEDBACK_STATES)[number];

export const OPPORTUNITY_FEEDBACK_TERMINAL_STATES: readonly WakeOpportunityFeedbackState[] = [
  'verified',
  'unable-to-address',
];

export const OPPORTUNITY_FEEDBACK_TRANSITIONS: Readonly<
  Record<WakeOpportunityFeedbackState, readonly WakeOpportunityFeedbackState[]>
> = {
  submitted: ['acknowledged', 'clarification-needed', 'unable-to-address'],
  acknowledged: ['addressed', 'clarification-needed', 'unable-to-address'],
  'clarification-needed': ['submitted', 'acknowledged', 'addressed', 'unable-to-address'],
  addressed: ['verified', 'clarification-needed', 'unable-to-address'],
  verified: [],
  'unable-to-address': [],
};

export function isOpportunityFeedbackState(value: unknown): value is WakeOpportunityFeedbackState {
  return typeof value === 'string' && (OPPORTUNITY_FEEDBACK_STATES as readonly string[]).includes(value);
}

export function isTerminalFeedbackState(state: WakeOpportunityFeedbackState): boolean {
  return state === 'verified' || state === 'unable-to-address';
}

export function canTransitionFeedbackState(
  from: WakeOpportunityFeedbackState,
  to: WakeOpportunityFeedbackState,
): boolean {
  return OPPORTUNITY_FEEDBACK_TRANSITIONS[from].includes(to);
}

export type OpportunityValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const isBoundedNonEmptyString = (value: unknown, maxLength: number): value is string => {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > maxLength) return false;
  if (value.trim() !== value) return false;
  return !hasControlChar(value);
};

const isOptionalTimestamp = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0);

/**
 * Derives a deterministic opaque item revision from the opportunity record state.
 * Changing status, evidence revision, expiry, or update timestamp produces a new revision.
 */
export function deriveOpportunityItemRevision(input: {
  readonly itemId: string;
  readonly evidenceRevision: string;
  readonly status: string;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
}): string {
  return `rev:${input.evidenceRevision}:${input.status}:${input.updatedAt}:${input.expiresAt ?? 'none'}`;
}

export const WakeOpportunityEvidenceLinkSchema = Type.Object(
  {
    evidenceId: Type.String({ minLength: 1, maxLength: OPPORTUNITY_ID_MAX_CHARS }),
    label: Type.String({ minLength: 1, maxLength: OPPORTUNITY_EVIDENCE_LABEL_MAX_CHARS }),
    evidenceRevision: Type.String({ minLength: 1, maxLength: OPPORTUNITY_ID_MAX_CHARS }),
    availability: Type.Union([Type.Literal('available'), Type.Literal('stale'), Type.Literal('unavailable')]),
    sha256: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    sizeBytes: Type.Optional(Type.Number({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export interface WakeOpportunityEvidenceLink {
  readonly evidenceId: string;
  readonly label: string;
  readonly evidenceRevision: string;
  readonly availability: OpportunityEvidenceAvailability;
  readonly sha256?: string;
  readonly sizeBytes?: number;
}

export const WakeOpportunityDispositionSummarySchema = Type.Object(
  {
    state: Type.Union([
      Type.Literal('active'),
      Type.Literal('dismissed'),
      Type.Literal('snoozed'),
      Type.Literal('expired'),
      Type.Literal('superseded'),
    ]),
    untilAt: Type.Optional(Type.Union([Type.Number({ minimum: 0 }), Type.Null()])),
  },
  { additionalProperties: false },
);

export interface WakeOpportunityDispositionSummary {
  readonly state: OpportunityDispositionState;
  readonly untilAt?: number | null;
}

/**
 * Authenticated, phone-first concise proactive opportunity card.
 * Always sets `attention: false` and `category: 'proactive_opportunity'` so proactive
 * suggestions remain strictly separate from permission approvals and push-attention alerts.
 */
export const WakeOpportunityCardSchema = Type.Object(
  {
    version: Type.Literal(1),
    category: Type.Literal('proactive_opportunity'),
    attention: Type.Literal(false),
    itemId: Type.String({ minLength: 1, maxLength: OPPORTUNITY_ID_MAX_CHARS }),
    itemRevision: Type.String({ minLength: 1, maxLength: OPPORTUNITY_ID_MAX_CHARS }),
    evidenceRevision: Type.String({ minLength: 1, maxLength: OPPORTUNITY_ID_MAX_CHARS }),
    recommendation: Type.String({ minLength: 1, maxLength: OPPORTUNITY_RECOMMENDATION_MAX_CHARS }),
    timingRationale: Type.String({ minLength: 1, maxLength: OPPORTUNITY_TIMING_RATIONALE_MAX_CHARS }),
    sourceBadges: Type.Array(Type.String({ minLength: 1, maxLength: OPPORTUNITY_SOURCE_BADGE_MAX_CHARS }), {
      maxItems: OPPORTUNITY_MAX_SOURCE_BADGES,
    }),
    evidenceLinks: Type.Array(WakeOpportunityEvidenceLinkSchema, {
      maxItems: OPPORTUNITY_MAX_EVIDENCE_LINKS,
    }),
    disposition: WakeOpportunityDispositionSummarySchema,
    expiresAt: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    openFeedbackCount: Type.Optional(Type.Number({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export interface WakeOpportunityCard {
  readonly version: typeof OPPORTUNITY_CARD_VERSION;
  readonly category: typeof OPPORTUNITY_CARD_CATEGORY;
  readonly attention: false;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly evidenceRevision: string;
  readonly recommendation: string;
  readonly timingRationale: string;
  readonly sourceBadges: readonly string[];
  readonly evidenceLinks: readonly WakeOpportunityEvidenceLink[];
  readonly disposition: WakeOpportunityDispositionSummary;
  readonly expiresAt: number | null;
  readonly openFeedbackCount?: number;
}

type _AssertTrue<T extends true> = T;
type _CardStatic = Static<typeof WakeOpportunityCardSchema>;
type _CardReadonlyStatic = {
  readonly [K in keyof _CardStatic]: _CardStatic[K] extends (infer U)[] ? readonly U[] : _CardStatic[K];
};
export type _AssertWakeOpportunityCardMatchesSchema = _AssertTrue<
  _CardReadonlyStatic extends WakeOpportunityCard
    ? WakeOpportunityCard extends _CardReadonlyStatic
      ? true
      : false
    : false
>;

export interface BuildWakeOpportunityCardInput {
  readonly itemId: string;
  readonly itemRevision: string;
  readonly evidenceRevision: string;
  readonly recommendation: string;
  readonly timingRationale: string;
  readonly sourceBadges?: readonly string[];
  readonly evidenceLinks?: readonly WakeOpportunityEvidenceLink[];
  readonly disposition: WakeOpportunityDispositionSummary;
  readonly expiresAt: number | null;
  readonly openFeedbackCount?: number;
}

/** Strictly builds and validates a single concise proactive card with `attention: false`. */
export function buildWakeOpportunityCard(
  input: BuildWakeOpportunityCardInput,
): OpportunityValidationResult<WakeOpportunityCard> {
  const badges = input.sourceBadges ?? [];
  const uniqueBadges: string[] = [];
  const seenBadges = new Set<string>();
  for (const badge of badges) {
    if (!isBoundedNonEmptyString(badge, OPPORTUNITY_SOURCE_BADGE_MAX_CHARS)) {
      return { ok: false, error: 'Source badge must be a non-empty trimmed string within length limits.' };
    }
    if (!seenBadges.has(badge)) {
      seenBadges.add(badge);
      uniqueBadges.push(badge);
    }
  }
  if (uniqueBadges.length > OPPORTUNITY_MAX_SOURCE_BADGES) {
    return { ok: false, error: `Too many source badges (max ${OPPORTUNITY_MAX_SOURCE_BADGES}).` };
  }

  const links = input.evidenceLinks ?? [];
  if (links.length > OPPORTUNITY_MAX_EVIDENCE_LINKS) {
    return { ok: false, error: `Too many evidence links (max ${OPPORTUNITY_MAX_EVIDENCE_LINKS}).` };
  }

  const candidate: WakeOpportunityCard = {
    version: OPPORTUNITY_CARD_VERSION,
    category: OPPORTUNITY_CARD_CATEGORY,
    attention: false,
    itemId: input.itemId,
    itemRevision: input.itemRevision,
    evidenceRevision: input.evidenceRevision,
    recommendation: input.recommendation,
    timingRationale: input.timingRationale,
    sourceBadges: uniqueBadges,
    evidenceLinks: links.map((link) => ({
      evidenceId: link.evidenceId,
      label: link.label,
      evidenceRevision: link.evidenceRevision,
      availability: link.availability,
      ...(link.sha256 !== undefined ? { sha256: link.sha256 } : {}),
      ...(link.sizeBytes !== undefined ? { sizeBytes: link.sizeBytes } : {}),
    })),
    disposition: {
      state: input.disposition.state,
      ...(input.disposition.untilAt !== undefined ? { untilAt: input.disposition.untilAt } : {}),
    },
    expiresAt: input.expiresAt,
    ...(input.openFeedbackCount !== undefined ? { openFeedbackCount: input.openFeedbackCount } : {}),
  };

  return validateWakeOpportunityCard(candidate);
}

/** Strictly validates a WakeOpportunityCard payload with no extra properties or forged attention flags. */
export function validateWakeOpportunityCard(value: unknown): OpportunityValidationResult<WakeOpportunityCard> {
  if (!isPlainObject(value)) {
    return { ok: false, error: 'Opportunity card must be an object.' };
  }
  const allowedKeys = new Set([
    'version',
    'category',
    'attention',
    'itemId',
    'itemRevision',
    'evidenceRevision',
    'recommendation',
    'timingRationale',
    'sourceBadges',
    'evidenceLinks',
    'disposition',
    'expiresAt',
    'openFeedbackCount',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `Unexpected opportunity card property: ${key}.` };
    }
  }
  if (value['version'] !== OPPORTUNITY_CARD_VERSION) {
    return { ok: false, error: 'Opportunity card version must be 1.' };
  }
  if (value['category'] !== OPPORTUNITY_CARD_CATEGORY) {
    return { ok: false, error: 'Opportunity card category must be "proactive_opportunity".' };
  }
  if (value['attention'] !== false) {
    return { ok: false, error: 'Proactive opportunity cards must set attention=false.' };
  }
  if (
    !isBoundedNonEmptyString(value['itemId'], OPPORTUNITY_ID_MAX_CHARS) ||
    !isBoundedNonEmptyString(value['itemRevision'], OPPORTUNITY_ID_MAX_CHARS) ||
    !isBoundedNonEmptyString(value['evidenceRevision'], OPPORTUNITY_ID_MAX_CHARS)
  ) {
    return { ok: false, error: 'Opportunity card identifiers and revisions must be bounded non-empty strings.' };
  }
  if (!isBoundedNonEmptyString(value['recommendation'], OPPORTUNITY_RECOMMENDATION_MAX_CHARS)) {
    return { ok: false, error: 'Opportunity card recommendation must be a bounded non-empty string.' };
  }
  if (!isBoundedNonEmptyString(value['timingRationale'], OPPORTUNITY_TIMING_RATIONALE_MAX_CHARS)) {
    return { ok: false, error: 'Opportunity card timing rationale must be a bounded non-empty string.' };
  }
  if (!isOptionalTimestamp(value['expiresAt'])) {
    return { ok: false, error: 'Opportunity card expiresAt must be a safe non-negative integer or null.' };
  }
  if (Object.hasOwn(value, 'openFeedbackCount')) {
    const count = value['openFeedbackCount'];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      return { ok: false, error: 'Opportunity card openFeedbackCount must be a non-negative integer.' };
    }
  }
  if (!Check(WakeOpportunityCardSchema, value)) {
    return { ok: false, error: 'Opportunity card failed WakeOpportunityCardSchema validation.' };
  }
  return { ok: true, value: value as WakeOpportunityCard };
}

export interface DecodedOpportunityEvidencePreview {
  readonly mimeType: string;
  readonly encoding: 'utf8' | 'base64';
  readonly content: string;
  readonly truncated: boolean;
  readonly sizeBytes: number;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBytesToBase64(bytes: Uint8Array): string {
  let output = '';
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    output += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    output += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    output += i + 1 < bytes.byteLength ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : '=';
    output += i + 2 < bytes.byteLength ? BASE64_ALPHABET[triplet & 0x3f] : '=';
  }
  return output;
}

/**
 * Decodes snapshot bytes into a bounded preview capped at 64 KiB, matching po-approval's
 * preview ceiling. Works identically on Node and Cloudflare Workers.
 */
export function decodeOpportunityEvidencePreview(
  bytes: Uint8Array,
  options?: { readonly mimeType?: string; readonly maxBytes?: number },
): DecodedOpportunityEvidencePreview {
  const maxBytes = Math.min(
    Math.max(1, options?.maxBytes ?? OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES),
    OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES,
  );
  const sizeBytes = bytes.byteLength;
  const truncated = sizeBytes > maxBytes;
  const slice = truncated ? bytes.subarray(0, maxBytes) : bytes;
  const mimeType = options?.mimeType ?? 'application/octet-stream';
  const isText =
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/xml' ||
    mimeType === 'application/x-ndjson';

  if (isText) {
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
      const content = decoder.decode(slice);
      return { mimeType, encoding: 'utf8', content, truncated, sizeBytes };
    } catch {
      // Fall through to base64 for invalid UTF-8 payloads.
    }
  }
  return {
    mimeType,
    encoding: 'base64',
    content: encodeBytesToBase64(slice),
    truncated,
    sizeBytes,
  };
}

export interface OpportunityFeedbackTransitionEntry {
  readonly state: WakeOpportunityFeedbackState;
  readonly at: number;
  readonly actor: string;
  readonly reason?: string;
}

export const WakeOpportunityFeedbackTransitionSchema = Type.Object(
  {
    state: Type.Union([
      Type.Literal('submitted'),
      Type.Literal('acknowledged'),
      Type.Literal('addressed'),
      Type.Literal('verified'),
      Type.Literal('clarification-needed'),
      Type.Literal('unable-to-address'),
    ]),
    at: Type.Number({ minimum: 0 }),
    actor: Type.String({ minLength: 1, maxLength: OPPORTUNITY_ID_MAX_CHARS }),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: OPPORTUNITY_FEEDBACK_REASON_MAX_CHARS })),
  },
  { additionalProperties: false },
);

/**
 * Exact-item feedback record bound to `(itemId, itemRevision, evidenceRevision, verifiedOwner, assistant)`.
 * Feedback never implicitly expands permissions or alters organizational direction.
 */
export interface WakeOpportunityFeedbackRecord {
  readonly feedbackId: string;
  readonly requestId: string;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly evidenceRevision: string;
  readonly verifiedOwner: string;
  readonly assistant: string;
  readonly note: string;
  readonly state: WakeOpportunityFeedbackState;
  readonly expandsPermissions: false;
  readonly altersOrgDirection: false;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly history: readonly OpportunityFeedbackTransitionEntry[];
}

export interface SubmitFeedbackValidationInput {
  readonly requestId: string;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly evidenceRevision: string;
  readonly verifiedOwner: string;
  readonly assistant: string;
  readonly note: string;
}

/** Validates an exact-item feedback submission strictly without echoing untrusted values. */
export function validateFeedbackSubmission(input: unknown): OpportunityValidationResult<SubmitFeedbackValidationInput> {
  if (!isPlainObject(input)) {
    return { ok: false, error: 'Feedback submission must be an object.' };
  }
  const requestId = input['requestId'];
  const itemId = input['itemId'];
  const itemRevision = input['itemRevision'];
  const evidenceRevision = input['evidenceRevision'];
  const verifiedOwner = input['verifiedOwner'];
  const assistant = input['assistant'];
  const note = input['note'];

  if (!isBoundedNonEmptyString(requestId, OPPORTUNITY_ID_MAX_CHARS)) {
    return { ok: false, error: 'Feedback field "requestId" must be a bounded non-empty trimmed string.' };
  }
  if (!isBoundedNonEmptyString(itemId, OPPORTUNITY_ID_MAX_CHARS)) {
    return { ok: false, error: 'Feedback field "itemId" must be a bounded non-empty trimmed string.' };
  }
  if (!isBoundedNonEmptyString(itemRevision, OPPORTUNITY_ID_MAX_CHARS)) {
    return { ok: false, error: 'Feedback field "itemRevision" must be a bounded non-empty trimmed string.' };
  }
  if (!isBoundedNonEmptyString(evidenceRevision, OPPORTUNITY_ID_MAX_CHARS)) {
    return { ok: false, error: 'Feedback field "evidenceRevision" must be a bounded non-empty trimmed string.' };
  }
  if (!isBoundedNonEmptyString(verifiedOwner, OPPORTUNITY_ID_MAX_CHARS)) {
    return { ok: false, error: 'Feedback field "verifiedOwner" must be a bounded non-empty trimmed string.' };
  }
  if (!isBoundedNonEmptyString(assistant, OPPORTUNITY_ID_MAX_CHARS)) {
    return { ok: false, error: 'Feedback field "assistant" must be a bounded non-empty trimmed string.' };
  }
  if (typeof note !== 'string') {
    return { ok: false, error: 'Feedback field "note" must be a string.' };
  }
  const trimmedNote = note.trim();
  if (trimmedNote.length === 0 || trimmedNote.length > OPPORTUNITY_FEEDBACK_NOTE_MAX_CHARS) {
    return {
      ok: false,
      error: `Feedback field "note" must be 1 to ${OPPORTUNITY_FEEDBACK_NOTE_MAX_CHARS} characters after trimming.`,
    };
  }
  return {
    ok: true,
    value: {
      requestId,
      itemId,
      itemRevision,
      evidenceRevision,
      verifiedOwner,
      assistant,
      note: trimmedNote,
    },
  };
}
