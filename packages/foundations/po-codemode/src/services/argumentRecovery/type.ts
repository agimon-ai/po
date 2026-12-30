/** Structured warning payload emitted when a codemode namespace recovers a harmless argument mistake. */
export interface ArgumentWarningInput {
  /** Qualified codemode member name, such as `files.find` or `history.read`. */
  readonly member: string;
  /** Concise adjustment description without raw argument values or secrets. */
  readonly detail: string;
  /** Canonical signature visible to the caller. */
  readonly signature: string;
}

/** Per-run deduplicated warning emitter backed by `PoCodemodeRun.note`. */
export interface ArgumentWarningReporter {
  /** Formats and emits a deduplicated argument-recovery warning. */
  warn(input: ArgumentWarningInput): void;
  /** Emits a deduplicated raw note string. */
  emit(message: string): void;
}

/** Result of trimming redundant trailing `undefined` positional arguments. */
export interface NormalizedTrailingArgs {
  readonly args: readonly unknown[];
  readonly trimmed: number;
}

/** Declarative rule for normalizing an unambiguous field alias to its canonical key. */
export interface FieldAliasRule {
  readonly alias: string;
  readonly canonical: string;
  /** Optional value normalizer; return `{ ok: false, reason }` to reject invalid alias values before dispatch. */
  readonly normalizeValue?: (
    value: unknown,
  ) => { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string };
  /** Equality predicate used when both canonical and alias keys are supplied. Defaults to `Object.is`. */
  readonly valuesEqual?: (canonicalValue: unknown, aliasValue: unknown) => boolean;
}

export type FieldAliasResult =
  | {
      readonly ok: true;
      readonly record: Record<string, unknown>;
      readonly warnings: readonly ArgumentWarningInput[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export type StripUnknownKeysResult =
  | {
      readonly ok: true;
      readonly record: Record<string, unknown>;
      readonly ignoredKeys: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };
