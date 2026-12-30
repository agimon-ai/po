import { describe, expect, it } from 'vitest';

import { LogQueryError } from '../src/index.js';
import { OperationCancelledError } from '../src/telemetry/core.js';

describe('@agimon-ai/po-logsink error identity', () => {
  it('preserves LogQueryError identity, code, cause, and JSON serialization', () => {
    const cause = new Error('ENOENT');
    const err = new LogQueryError({
      code: 'missing-database',
      message: 'No retained log database is available.',
      cause,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(LogQueryError);
    expect(err._tag).toBe('LogQueryError');
    expect(err.name).toBe('LogQueryError');
    expect(err.code).toBe('missing-database');
    expect(err.message).toBe('No retained log database is available.');
    expect(err.cause).toBe(cause);

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'LogQueryError',
      code: 'missing-database',
      message: 'No retained log database is available.',
    });
  });

  it('preserves OperationCancelledError identity, default message, cause, and JSON serialization', () => {
    const bare = new OperationCancelledError({});
    expect(bare).toBeInstanceOf(Error);
    expect(bare).toBeInstanceOf(OperationCancelledError);
    expect(bare._tag).toBe('OperationCancelledError');
    expect(bare.name).toBe('OperationCancelledError');
    expect(bare.message).toBe('The operation was cancelled');

    const cause = new Error('aborted');
    const withCause = new OperationCancelledError({ cause });
    expect(withCause.cause).toBe(cause);
    expect(withCause.message).toBe('The operation was cancelled');

    const parsed = JSON.parse(JSON.stringify(bare)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'OperationCancelledError',
    });
  });
});
