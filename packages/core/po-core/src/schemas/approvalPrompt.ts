import { Type } from 'typebox';
import { Check } from 'typebox/value';

// Client-safe half of the approval contract: web and native import this without the server service contract.

/** Caps on the plain text an approval carries, applied by the gate and checked again on every hop. */
export const PO_APPROVAL_TEXT_LIMITS = Object.freeze({
  title: 120,
  /** The short name of the feature asking, such as `Calendar`. */
  source: 40,
  summary: 600,
  details: 12,
  label: 60,
  value: 300,
  name: 200,
  /** UTF-16 code units of the verbatim text a person approves, the form review text ceiling. */
  content: 64 * 1024,
  /** The person's optional note on an approval or denial. */
  feedback: 2000,
});

/** Largest optional HTML report, in bytes, an approval pins and reads whole. */
export const PO_APPROVAL_REPORT_MAX_BYTES = 2 * 1024 * 1024;

/** Structured failure codes on approval replies, so clients classify errors without parsing text. */
export type PoApprovalFailureCode =
  | 'stale_revision'
  | 'gone'
  | 'host_disconnected'
  | 'forbidden'
  | 'not_found'
  | 'too_large'
  | 'unavailable';

/** Plain text the approval card shows and Voice reads. Package code builds it from validated input; never secrets. */
export interface PoApprovalDescription {
  /** The feature asking, in one or two words (`Calendar`, `Browser`). Shown as `<source> · Awaiting approval`. */
  readonly source?: string;
  readonly title: string;
  readonly summary: string;
  readonly details?: readonly { readonly label: string; readonly value: string }[];
  /** The exact text being approved, shown whole with its whitespace. Never clipped: oversize text is refused. */
  readonly content?: string;
  /** Files in the requesting session's artifacts, never absolute paths, URLs or file contents. */
  readonly artifacts?: readonly { readonly path: string; readonly label: string }[];
  /** Optional self-contained HTML report in the session's artifacts (`.html` or `.htm`), separate from `artifacts`. */
  readonly report?: { readonly path: string; readonly label: string };
  /** Session artifact folder (`approvals/<name>`) holding this approval's report and assistant evidence, once created. */
  readonly artifactFolder?: string;
  /** When true, approval submission fails closed if artifact snapshots or complete previews cannot be pinned. */
  readonly evidenceRequired?: boolean;
  /** Internal: set only by the approval gate from `PoApprovalPolicy.ownerOnly`; a package's own value is dropped. */
  readonly ownerOnly?: true;
  /** Internal: set only by the approval gate from `PoApprovalPolicy.verifyDevice`; a package's own value is dropped. */
  readonly verifyDevice?: true;
  /** Internal: set only by the approval gate from `PoApprovalPolicy.waitForDecision`; a package's own value is dropped. */
  readonly waitForDecision?: true;
}

export interface PoApprovalOperation {
  /** `grant` mints a single-use grant for a retried call; `escalation` is a decision-only nominee escalation that never runs a tool. */
  readonly kind: 'tool' | 'codemode' | 'grant' | 'escalation' | 'review';
  /** The tool name, or the member path such as `unsendbox.send`. */
  readonly name: string;
}

/** What a client sees on a pending approval: the bounded description, never the call's raw arguments. */
export interface PoApprovalPrompt extends PoApprovalDescription {
  readonly id: string;
  readonly toolCallId: string;
  readonly operation: PoApprovalOperation;
  readonly requirement: 'ask' | 'human';
  /** Current approval record revision for staleness fencing. */
  readonly revision?: number;
  /** Per-recipient permission indicator (`false` for view-only subscribers). */
  readonly canDecide?: boolean;
}

const L = PO_APPROVAL_TEXT_LIMITS;
const Name = Type.String({ minLength: 1, maxLength: L.name });
/** Session-relative path: rejects empty, absolute and parent paths, host artifacts, URLs, and control characters. */
const SESSION_PATH_PATTERN =
  '^(?!host/)(?!.*(?:^|/)\\.{1,2}(?:/|$))[^/\\\\:\\x00-\\x1f]+(?:/[^/\\\\:\\x00-\\x1f]+)*(?![\\s\\S])';
export const PoApprovalArtifactsSchema = Type.Array(
  Type.Object({
    path: Type.String({ maxLength: 512, pattern: SESSION_PATH_PATTERN }),
    label: Type.String({ minLength: 1, maxLength: L.label }),
  }),
  { maxItems: 8 },
);
/** A session-relative `.html`/`.htm` report; the extension check runs in `parsePoApprovalPrompt` because patterns cannot carry flags. */
export const PoApprovalReportSchema = Type.Object({
  path: Type.String({ maxLength: 512, pattern: SESSION_PATH_PATTERN }),
  label: Type.String({ minLength: 1, maxLength: L.label }),
});
const REPORT_EXTENSION = /\.html?$/iu;
/** Folder under the session artifacts that holds one approval's report and evidence. */
export const PO_APPROVAL_ARTIFACT_FOLDER_PATTERN = '^approvals/[a-z0-9][a-z0-9._-]{0,79}$';
export const PoApprovalPromptSchema = Type.Object({
  id: Name,
  toolCallId: Name,
  operation: Type.Object({
    kind: Type.Union([
      Type.Literal('tool'),
      Type.Literal('codemode'),
      Type.Literal('grant'),
      Type.Literal('escalation'),
      Type.Literal('review'),
    ]),
    name: Name,
  }),
  requirement: Type.Union([Type.Literal('ask'), Type.Literal('human')]),
  source: Type.Optional(Type.String({ minLength: 1, maxLength: L.source })),
  title: Type.String({ minLength: 1, maxLength: L.title }),
  summary: Type.String({ maxLength: L.summary }),
  details: Type.Optional(
    Type.Array(
      Type.Object({ label: Type.String({ maxLength: L.label }), value: Type.String({ maxLength: L.value }) }),
      { maxItems: L.details },
    ),
  ),
  content: Type.Optional(Type.String({ maxLength: L.content })),
  artifacts: Type.Optional(PoApprovalArtifactsSchema),
  report: Type.Optional(PoApprovalReportSchema),
  artifactFolder: Type.Optional(Type.String({ pattern: PO_APPROVAL_ARTIFACT_FOLDER_PATTERN })),
  revision: Type.Optional(Type.Integer({ minimum: 1 })),
  canDecide: Type.Optional(Type.Boolean()),
});

/**
 * The marker of an approval dialog on every hop (client frame, hub attention, app prompt). Returns a copy holding only
 * the known bounded fields, or undefined for anything else, so a malformed envelope falls back to the plain dialog.
 */
export function parsePoApprovalPrompt(value: unknown): PoApprovalPrompt | undefined {
  if (!Check(PoApprovalPromptSchema, value)) return undefined;
  if (value.report !== undefined && !REPORT_EXTENSION.test(value.report.path)) return undefined;
  return {
    id: value.id,
    toolCallId: value.toolCallId,
    operation: { kind: value.operation.kind, name: value.operation.name },
    requirement: value.requirement,
    ...(value.source === undefined ? {} : { source: value.source }),
    title: value.title,
    summary: value.summary,
    ...(value.details === undefined
      ? {}
      : { details: value.details.map((detail) => ({ label: detail.label, value: detail.value })) }),
    ...(value.content === undefined ? {} : { content: value.content }),
    ...(value.artifacts === undefined
      ? {}
      : { artifacts: value.artifacts.map(({ path, label }) => ({ path, label })) }),
    ...(value.report === undefined ? {} : { report: { path: value.report.path, label: value.report.label } }),
    ...(value.artifactFolder === undefined ? {} : { artifactFolder: value.artifactFolder }),
    ...(value.revision === undefined ? {} : { revision: value.revision }),
    ...(value.canDecide === undefined ? {} : { canDecide: value.canDecide }),
  };
}

/**
 * Direct event (per session) carrying the one pending approval Voice may read aloud, or null when there is
 * none or more than one. The bounded description only; Voice answers through the approval route.
 */
export const PO_APPROVAL_VOICE_EVENT = 'po/approval-voice';
