import { Data } from 'effect';

function pathBasename(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '');
  if (trimmed.length === 0) return '';
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/** Raised when esbuild reports compilation errors. */
export class SpecBundlerBuildError extends Data.TaggedError('SpecBundlerBuildError')<{
  readonly specPath: string;
  readonly buildErrors: string;
  readonly cause?: unknown;
}> {
  readonly code = 'SPEC_BUNDLER_BUILD_FAILED';
  readonly recovery = 'Check the spec file for syntax errors and ensure all imports are resolvable.';

  override get message(): string {
    return `Failed to bundle spec "${pathBasename(this.specPath)}": ${this.buildErrors}`;
  }
}

/** Raised when bundling completes successfully but produces no output artifact. */
export class SpecBundlerNoOutputError extends Data.TaggedError('SpecBundlerNoOutputError')<{
  readonly specPath: string;
  readonly stderr?: string;
  readonly cause?: unknown;
}> {
  readonly code = 'SPEC_BUNDLER_NO_OUTPUT';
  readonly recovery = 'Verify the spec file exists and contains valid TypeScript/JavaScript.';

  override get message(): string {
    const detail = this.stderr ? `: ${this.stderr}` : '';
    return `Bundling produced no output for "${pathBasename(this.specPath)}"${detail}`;
  }
}

/** Raised when filesystem I/O (mkdir) fails during bundling. */
export class SpecBundlerIoError extends Data.TaggedError('SpecBundlerIoError')<{
  readonly operation: string;
  readonly targetPath: string;
  readonly cause?: unknown;
}> {
  readonly code = 'SPEC_BUNDLER_IO_FAILED';
  readonly recovery = 'Check filesystem permissions and available disk space.';

  override get message(): string {
    return `${this.operation} at "${this.targetPath}"`;
  }
}
