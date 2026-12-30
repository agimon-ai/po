import { Data } from 'effect';

import type { PoReadinessErrorCode } from '../services/readiness';

/** `database:` in config.yaml is malformed or names a plaintext connection string. */
export class DatabaseConfigError extends Data.TaggedError('DatabaseConfigError')<{
  readonly message: string;
  readonly filePath: string;
}> {}

export class SettingsRejected extends Data.TaggedError('SettingsRejected')<{ readonly response: Response }> {}

export class ConfigInitializationError extends Data.TaggedError('ConfigInitializationError')<{
  readonly cause: unknown;
  readonly message: string;
}> {}

/** Thrown when `~/.po/profiles.yaml` changed between planning and committing a root. */
export class ProfileCatalogChangedError extends Data.TaggedError('ProfileCatalogChangedError')<{
  readonly filePath: string;
}> {
  override get message(): string {
    return `${this.filePath} changed while it was being updated`;
  }
}

/** The file changed since the caller read it. `hash` is what it holds now. */
export class PoConfigConflictError extends Data.TaggedError('PoConfigConflictError')<{
  readonly filePath: string;
  readonly hash: string;
}> {
  override get message(): string {
    return `Po config at ${this.filePath} changed since it was read.`;
  }
}

/** Error returned to package callers without exposing task-specific rejection shapes. */
export class PoReadinessError extends Data.TaggedError('PoReadinessError')<{
  readonly code: PoReadinessErrorCode;
  readonly message: string;
  readonly packageId?: string;
  readonly generation?: string;
  readonly cause?: unknown;
}> {}

const CONFIG_SCOPE_ERROR = 'PoConfigScopeError';

/** A workspace config sets something only the host may set. The message is written for the person and holds no values. */
export class PoConfigScopeError extends Data.TaggedError(CONFIG_SCOPE_ERROR)<{ readonly message: string }> {}

/** Error identity must survive independently bundled server and extension graphs. */
export function isPoConfigScopeError(error: unknown): error is Error {
  return error instanceof Error && error.name === CONFIG_SCOPE_ERROR;
}

/** No Po config store is bound on the scope's path; `acquireConfigStore` and the store proxy throw it. */
export class ConfigStoreUnavailableError extends Data.TaggedError('ConfigStoreUnavailableError')<{}> {
  override get message(): string {
    return 'No Po config store is bound for this scope.';
  }
}

/** Internal opaque failure inside restricted Liquid input template resolution. */
export class InputTemplateFailure extends Data.TaggedError('InputTemplateFailure') {}

/** Internal wrapper for notification rejections inside the readiness coordinator. */
export class ReadinessNotifyError extends Data.TaggedError('ReadinessNotifyError')<{ readonly cause: unknown }> {}

/** Internal wrapper for task rejections inside the readiness coordinator. */
export class ReadinessTaskError extends Data.TaggedError('ReadinessTaskError')<{ readonly cause: unknown }> {}
