import { Data } from 'effect';

const FILE_ERROR_CODES: Readonly<Record<string, string>> = {
  not_found: 'ENOENT',
  loop: 'ELOOP',
  not_directory: 'ENOTDIR',
  already_exists: 'EEXIST',
  permission_denied: 'EACCES',
  is_directory: 'EISDIR',
};

export class ImageIoError extends Data.TaggedError('ImageIoError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  get code(): string | undefined {
    const { cause } = this;
    if (cause !== null && typeof cause === 'object') {
      const details =
        'details' in cause && cause.details !== null && typeof cause.details === 'object' ? cause.details : undefined;
      if (details && 'nativeCode' in details && typeof details.nativeCode === 'string') return details.nativeCode;
      if ('code' in cause && typeof cause.code === 'string') return FILE_ERROR_CODES[cause.code] ?? cause.code;
    }
    return undefined;
  }
}
