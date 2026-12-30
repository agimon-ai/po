import { Type } from 'typebox';

import { HELPER_MAX_LINE_CHARS } from '../constants/ios';

const BundleId = Type.String({ pattern: '^[A-Za-z0-9.-]{1,155}$' });
const LeaseId = Type.String({ minLength: 1, maxLength: 64 });
const Name = Type.String({ pattern: '^[A-Za-z0-9._-]{1,155}$' });

export const AcquireSchema = Type.Object(
  {
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    separate: Type.Optional(Type.Boolean()),
    waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 3_600_000 })),
  },
  { additionalProperties: false },
);

export const ReleaseSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    reset: Type.Optional(Type.Union([Type.Literal('apps'), Type.Literal('erase')])),
  },
  { additionalProperties: false },
);

export const LeaseOnlySchema = Type.Object({ leaseId: Type.Optional(LeaseId) }, { additionalProperties: false });

export const InstallSchema = Type.Object(
  { path: Type.String({ minLength: 2, maxLength: 4096, pattern: '^/.*\\.app/?$' }), leaseId: Type.Optional(LeaseId) },
  { additionalProperties: false },
);

export const BundleSchema = Type.Object(
  { bundleId: BundleId, leaseId: Type.Optional(LeaseId) },
  { additionalProperties: false },
);

export const LaunchSchema = Type.Object(
  {
    bundleId: BundleId,
    args: Type.Optional(Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 32 })),
    leaseId: Type.Optional(LeaseId),
  },
  { additionalProperties: false },
);

export const OpenUrlSchema = Type.Object(
  {
    url: Type.String({ minLength: 3, maxLength: 2048, pattern: '^[A-Za-z][A-Za-z0-9+.-]*:' }),
    leaseId: Type.Optional(LeaseId),
  },
  { additionalProperties: false },
);

export const LogsSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    lastSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
    maxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
    process: Type.Optional(Name),
    subsystem: Type.Optional(Name),
  },
  { additionalProperties: false },
);

const Coordinate = Type.Number({ minimum: 0, maximum: 10_000 });
const Point = Type.Object({ x: Coordinate, y: Coordinate }, { additionalProperties: false });

/** An element by ref, by query (with nth to pick among matches), or a raw point in screen points. */
const TargetFields = {
  ref: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  role: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  nth: Type.Optional(Type.Integer({ minimum: 0, maximum: 999_999 })),
  x: Type.Optional(Coordinate),
  y: Type.Optional(Coordinate),
};

const ObserveLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 }));

export const ObserveSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    label: TargetFields.label,
    role: TargetFields.role,
    id: TargetFields.id,
    maxElements: ObserveLimit,
    maxDepth: ObserveLimit,
    maxScanned: ObserveLimit,
    maxLabel: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
    inlineMaxBytes: Type.Optional(Type.Integer({ minimum: 0, maximum: HELPER_MAX_LINE_CHARS })),
    output: Type.Optional(Type.Union([Type.Literal('inline'), Type.Literal('file')])),
  },
  { additionalProperties: false },
);

export const StartRecordingSchema = Type.Object(
  { leaseId: Type.Optional(LeaseId), maxSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })) },
  { additionalProperties: false },
);

export const TapSchema = Type.Object(
  { leaseId: Type.Optional(LeaseId), ...TargetFields },
  { additionalProperties: false },
);

export const TypeTextSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    text: Type.String({ minLength: 1, maxLength: 2000 }),
    submit: Type.Optional(Type.Boolean()),
    ...TargetFields,
  },
  { additionalProperties: false },
);

export const SwipeSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    from: Type.Optional(Point),
    to: Type.Optional(Point),
    direction: Type.Optional(
      Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('left'), Type.Literal('right')]),
    ),
    durationMs: Type.Optional(Type.Integer({ minimum: 50, maximum: 5000 })),
    ref: TargetFields.ref,
    label: TargetFields.label,
    role: TargetFields.role,
    id: TargetFields.id,
    nth: TargetFields.nth,
  },
  { additionalProperties: false },
);

export const PressButtonSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    button: Type.Union([
      Type.Literal('home'),
      Type.Literal('lock'),
      Type.Literal('siri'),
      Type.Literal('volumeUp'),
      Type.Literal('volumeDown'),
    ]),
  },
  { additionalProperties: false },
);

export const WaitForSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    label: TargetFields.label,
    role: TargetFields.role,
    id: TargetFields.id,
    gone: Type.Optional(Type.Boolean()),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 120_000 })),
  },
  { additionalProperties: false },
);

export const SettleSchema = Type.Object(
  {
    leaseId: Type.Optional(LeaseId),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000 })),
    quietMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 10_000 })),
  },
  { additionalProperties: false },
);

export const AcquireDeviceSchema = Type.Object(
  {
    udid: Type.String({ pattern: '^[0-9A-Fa-f-]{20,40}$' }),
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  },
  { additionalProperties: false },
);
