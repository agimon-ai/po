import { describe, expect, it } from 'vitest';

import { SandboxError } from '../../src/dataTypes/sandboxErrors';

describe('@agimon-ai/po-sandbox error identity', () => {
  it('preserves SandboxError identity, message, and cause', () => {
    const cause = new Error('socket closed');
    const err = new SandboxError({ message: 'Sandbox failed to start.', cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(SandboxError);
    expect(err._tag).toBe('SandboxError');
    expect(err.name).toBe('SandboxError');
    expect(err.message).toBe('Sandbox failed to start.');
    expect(err.cause).toBe(cause);
  });
});
