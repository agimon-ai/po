import { PO_APPROVAL_TEXT_LIMITS, PoApprovalPromptSchema } from '@agimon-ai/po-core/approval';
import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

import { approvalMethodService } from '../types/approvalActivity';

const Address = { service: approvalMethodService, scope: 'session', direction: 'client-to-server' } as const;
const Id = Type.String({ minLength: 1, maxLength: 200 });
const HostAddress = { ...Address, scope: 'host' } as const;
/** Optional human note: allowed on deny for all cards, and on both approve and deny for decision-only escalations. */
const Feedback = Type.Optional(Type.String({ maxLength: PO_APPROVAL_TEXT_LIMITS.feedback }));
const FailureCode = Type.Optional(
  Type.Union([
    Type.Literal('stale_revision'),
    Type.Literal('gone'),
    Type.Literal('host_disconnected'),
    Type.Literal('forbidden'),
    Type.Literal('not_found'),
    Type.Literal('too_large'),
    Type.Literal('unavailable'),
  ]),
);
const Reply = Type.Union([
  Type.Object({ ok: Type.Literal(true) }),
  Type.Object({ ok: Type.Literal(false), message: Type.String(), code: FailureCode }),
]);
/** One report plus up to 8 evidence artifacts. */
export const APPROVAL_PINNED_ARTIFACTS_MAX = 9;

const PinnedArtifactRefSchema = Type.Object({
  approvalId: Id,
  revision: Type.Integer({ minimum: 1 }),
  pinIndex: Type.Integer({ minimum: 0 }),
  sha256: Type.String({ minLength: 64, maxLength: 64 }),
  sizeBytes: Type.Integer({ minimum: 0 }),
  label: Type.String({ minLength: 1, maxLength: 120 }),
  path: Type.String({ minLength: 1, maxLength: 512 }),
  role: Type.Optional(Type.Union([Type.Literal('report'), Type.Literal('evidence')])),
  origin: Type.Optional(Type.Union([Type.Literal('request'), Type.Literal('assistant')])),
  folderPath: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
});

/** Owner-client recovery reads bounded pages without mounting or waking any session. */
export const approvalSnapshotMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'snapshot',
  input: Type.Union([
    Type.Object({ offset: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
    Type.Object(
      { sessionId: Id, id: Id, expectedRevision: Type.Integer({ minimum: 1 }) },
      { additionalProperties: false },
    ),
  ]),
  output: Type.Object({
    cards: Type.Array(
      Type.Intersect([
        PoApprovalPromptSchema,
        Type.Object({
          sessionId: Id,
          revision: Type.Integer({ minimum: 1 }),
          state: Type.Union([
            Type.Literal('pending'),
            Type.Literal('approved'),
            Type.Literal('running'),
            Type.Literal('interrupted'),
          ]),
          ownerOnly: Type.Optional(Type.Literal(true)),
          verifyDevice: Type.Optional(Type.Literal(true)),
          eligibleAuthority: Type.Optional(Type.Union([Type.Literal('owner'), Type.Literal('interacting-member')])),
          canInspectEvidence: Type.Optional(Type.Boolean()),
          reason: Type.Optional(Type.String()),
          sessionGone: Type.Optional(Type.Literal(true)),
          sessionName: Type.Optional(Type.String({ maxLength: 200 })),
          workspaceName: Type.Optional(Type.String({ maxLength: 200 })),
          workspaceId: Type.Optional(Type.String({ maxLength: 200 })),
          pinnedEvidenceCount: Type.Optional(Type.Integer({ minimum: 0 })),
          pinnedArtifacts: Type.Optional(
            Type.Array(PinnedArtifactRefSchema, { maxItems: APPROVAL_PINNED_ARTIFACTS_MAX }),
          ),
        }),
      ]),
      { maxItems: 50 },
    ),
    nextOffset: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  }),
});

export const approvalGlobalDecideMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'decide',
  input: Type.Object(
    {
      sessionId: Id,
      id: Id,
      revision: Type.Integer({ minimum: 1 }),
      decision: Type.Union([Type.Literal('approve'), Type.Literal('deny'), Type.Literal('revokeReview')]),
      feedback: Feedback,
      liveReviewId: Type.Optional(Id),
    },
    { additionalProperties: false },
  ),
  output: Reply,
});

export const approvalGlobalDismissMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'dismiss',
  input: Type.Object(
    { sessionId: Id, id: Id, revision: Type.Integer({ minimum: 1 }) },
    { additionalProperties: false },
  ),
  output: Reply,
});

/** Dormant-safe global host-level immutable pinned evidence preview (never reads live mutable paths). */
export const approvalGlobalEvidenceMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'evidence',
  input: Type.Object(
    {
      sessionId: Id,
      approvalId: Id,
      revision: Type.Integer({ minimum: 1 }),
      pinIndex: Type.Integer({ minimum: 0, maximum: 64 }),
      /** Read HTML whole up to the report limit instead of the 64 KiB preview. */
      full: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  output: Type.Union([
    Type.Object({
      ok: Type.Literal(true),
      label: Type.String(),
      path: Type.String(),
      sha256: Type.String(),
      sizeBytes: Type.Integer({ minimum: 0 }),
      mimeType: Type.String(),
      encoding: Type.Union([Type.Literal('utf8'), Type.Literal('base64')]),
      content: Type.String(),
      truncated: Type.Boolean(),
    }),
    Type.Object({
      ok: Type.Literal(false),
      message: Type.String(),
      code: FailureCode,
    }),
  ]),
});

/** The person's Approve or Deny for one pending request, naming the revision the card showed. */
export const approvalDecideMethod = definePoPluginMethod({
  ...Address,
  method: 'decide',
  input: Type.Object(
    {
      id: Id,
      revision: Type.Integer({ minimum: 1 }),
      decision: Type.Union([Type.Literal('approve'), Type.Literal('deny'), Type.Literal('revokeReview')]),
      feedback: Feedback,
      liveReviewId: Type.Optional(Id),
    },
    { additionalProperties: false },
  ),
  output: Reply,
});

/** Clears an approved call its session can no longer run. Nothing runs. */
export const approvalDismissMethod = definePoPluginMethod({
  ...Address,
  method: 'dismiss',
  input: Type.Object({ id: Id }, { additionalProperties: false }),
  output: Reply,
});
