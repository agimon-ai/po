import { Data } from 'effect';

const PROMPT_ADMISSION_ERROR = 'PoHeadlessPromptAdmissionError';
const STARTUP_READINESS_ERROR = 'PoHeadlessStartupReadinessError';

/** Admission is a host boundary, not an advisory package-hook failure. */
export class PoHeadlessPromptAdmissionError extends Data.Error<{ readonly cause: unknown }> {
  readonly _tag: typeof PROMPT_ADMISSION_ERROR | typeof STARTUP_READINESS_ERROR = PROMPT_ADMISSION_ERROR;
  override get name(): string {
    return this._tag;
  }
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

const STARTUP_READINESS = {
  selection: ['profile_not_applied', 'Required profile selection is not ready.'],
  provider: ['provider_not_ready', 'Required provider is not ready. Retry session startup.'],
  plugin: ['plugin_not_ready', 'A plugin is not ready. Retry session startup.'],
} as const;

/** Required startup admission failed. The launcher may retry provider or plugin initialization. */
export class PoHeadlessStartupReadinessError extends PoHeadlessPromptAdmissionError {
  override readonly _tag = STARTUP_READINESS_ERROR;
  readonly code = 'PO_STARTUP_NOT_READY' as const;
  readonly reason: keyof typeof STARTUP_READINESS;
  readonly retryable: boolean;
  readonly lifecycleReason: (typeof STARTUP_READINESS)[keyof typeof STARTUP_READINESS][0];

  constructor(props: { readonly reason: keyof typeof STARTUP_READINESS }) {
    super({ cause: new Error(STARTUP_READINESS[props.reason][1]) });
    this.reason = props.reason;
    this.lifecycleReason = STARTUP_READINESS[props.reason][0];
    this.retryable = props.reason !== 'selection';
  }
}

const SESSION_SETUP_ERROR = 'PoSessionSetupError';

/**
 * A session cannot start until the user fixes their setup, such as configuring a model.
 *
 * Its message is written for the user and says what to do, so a server returns it as is
 * rather than hiding it behind a generic internal error.
 */
export class PoSessionSetupError extends Data.TaggedError(SESSION_SETUP_ERROR)<{
  readonly message: string;
  /** Lets a client offer the matching fix without reading the message. */
  readonly code?: 'model_unavailable';
}> {}

/** Error identity must survive independently bundled server and extension graphs. */
export function isPoSessionSetupError(error: unknown): error is Error {
  return error instanceof Error && error.name === SESSION_SETUP_ERROR;
}

/** Error identity must survive independently bundled server and extension graphs. */
export function isPoHeadlessPromptAdmissionError(error: unknown): boolean {
  return error instanceof Error && (error.name === PROMPT_ADMISSION_ERROR || error.name === STARTUP_READINESS_ERROR);
}

const TOOL_BUSY_ERROR = 'PoHeadlessToolBusyError';

/** The tool and its hooks have not started. */
export class PoHeadlessToolBusyError extends Data.TaggedError(TOOL_BUSY_ERROR)<{}> {
  override get message(): string {
    return 'An operation is already running';
  }
}

export function isPoHeadlessToolBusyError(error: unknown): boolean {
  return error instanceof Error && error.name === TOOL_BUSY_ERROR;
}

export interface PoImageGenerationFailure {
  readonly kind: 'usage_limit_exceeded';
  readonly limitId: 'image_gen' | 'imagegen_premium';
  /** Unix time in seconds. */
  readonly resetsAt?: number;
}

/** Credential-free image quota error, including correlation metadata when available. */
export class PoImageGenerationError extends Data.TaggedError('PoImageGenerationError')<{
  readonly requestId?: string;
  readonly failure?: PoImageGenerationFailure;
}> {
  override get message(): string {
    return 'Image generation quota reached.';
  }
}

/** Error identity and metadata validation survive independently bundled package graphs. */
export function isPoImageGenerationError(error: unknown): error is PoImageGenerationError {
  if (!(error instanceof Error) || error.name !== 'PoImageGenerationError') return false;
  const candidate = error as PoImageGenerationError;
  if (
    candidate.requestId !== undefined &&
    (typeof candidate.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(candidate.requestId))
  )
    return false;
  const failure = candidate.failure;
  return (
    failure === undefined ||
    (typeof failure === 'object' &&
      failure !== null &&
      !Array.isArray(failure) &&
      failure.kind === 'usage_limit_exceeded' &&
      (failure.limitId === 'image_gen' || failure.limitId === 'imagegen_premium') &&
      (failure.resetsAt === undefined || (Number.isSafeInteger(failure.resetsAt) && failure.resetsAt >= 0)))
  );
}

export { PoFeatureAuthError, isPoFeatureAuthError, type PoFeatureAuthFailure } from '@agimon-ai/po-provider';
