import { describe, expect, it } from 'vitest';

import { Refusal } from '../../src/dataTypes/controlErrors';
import { PoTeamExpectedError } from '../../src/dataTypes/teamErrors';

describe('po-team tagged errors', () => {
  it('preserves Refusal identity and message', () => {
    const error = new Refusal({ message: 'Stop was not submitted.' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(Refusal);
    expect(error._tag).toBe('Refusal');
    expect(error.name).toBe('Refusal');
    expect(error.message).toBe('Stop was not submitted.');
  });

  it('preserves PoTeamExpectedError identity, fields, and formatted message', () => {
    const error = new PoTeamExpectedError({
      code: 'run_not_found',
      detail: "No run matches 'run-1'.",
      retryable: false,
      recovery: 'Retry with an exact id.',
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PoTeamExpectedError);
    expect(error._tag).toBe('PoTeamExpectedError');
    expect(error.name).toBe('PoTeamExpectedError');
    expect(error.code).toBe('run_not_found');
    expect(error.retryable).toBe(false);
    expect(error.recovery).toBe('Retry with an exact id.');
    expect(error.message).toBe("[run_not_found] No run matches 'run-1'.\nRecovery: Retry with an exact id.");
  });
});
