import { describe, expect, it } from 'vitest';

import { ScaffoldLockedError, ScaffoldFenceError } from '../../src/dataTypes/scaffoldAuthorityErrors';
import { ScaffoldCodedError } from '../../src/dataTypes/ScaffoldCodedError';
import { ScaffoldSetChangedError } from '../../src/dataTypes/ScaffoldSetChangedError';

describe('po-scaffold error identity', () => {
  it('ScaffoldLockedError carries tag, name, code, message, and Error prototype', () => {
    const error = new ScaffoldLockedError({ message: 'scaffold_locked: busy' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ScaffoldLockedError);
    expect(error._tag).toBe('ScaffoldLockedError');
    expect(error.name).toBe('ScaffoldLockedError');
    expect(error.code).toBe('scaffold_locked');
    expect(error.message).toBe('scaffold_locked: busy');
  });

  it('ScaffoldFenceError carries tag, name, code, message, and Error prototype', () => {
    const error = new ScaffoldFenceError({ message: 'scaffold_locked: expired' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ScaffoldFenceError);
    expect(error._tag).toBe('ScaffoldFenceError');
    expect(error.name).toBe('ScaffoldFenceError');
    expect(error.code).toBe('scaffold_locked');
    expect(error.message).toBe('scaffold_locked: expired');
  });

  it('ScaffoldCodedError carries tag, name, code, formatted message, cause, status, and Error prototype', () => {
    const cause = new Error('root');
    const error = new ScaffoldCodedError({
      code: 'scaffold_path_invalid',
      detail: 'Bad path.',
      cause,
      status: 400,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ScaffoldCodedError);
    expect(error._tag).toBe('ScaffoldCodedError');
    expect(error.name).toBe('ScaffoldCodedError');
    expect(error.code).toBe('scaffold_path_invalid');
    expect(error.status).toBe(400);
    expect(error.cause).toBe(cause);
    expect(error.message).toBe('[scaffold_path_invalid] Bad path.');

    const prefixed = new ScaffoldCodedError({
      code: 'scaffold_path_invalid',
      detail: '[scaffold_path_invalid] Already prefixed.',
    });
    expect(prefixed.message).toBe('[scaffold_path_invalid] Already prefixed.');
  });

  it('ScaffoldSetChangedError carries tag, name, message, and Error prototype', () => {
    const error = new ScaffoldSetChangedError({ message: 'Set changed.' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ScaffoldSetChangedError);
    expect(error._tag).toBe('ScaffoldSetChangedError');
    expect(error.name).toBe('ScaffoldSetChangedError');
    expect(error.message).toBe('Set changed.');
  });
});
