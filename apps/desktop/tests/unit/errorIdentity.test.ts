import { describe, expect, it } from 'vitest';

import { AgentDesktopProtocolError, ComputerUseBackendError } from '../../src/dataTypes/computerUseErrors';
import { DesktopLifecycleFailure } from '../../src/dataTypes/desktopErrors';

describe('po-desktop-app error identity', () => {
  it('preserves tag, name, original, and instanceof for DesktopLifecycleFailure', () => {
    const original = new Error('startup failed');
    const error = new DesktopLifecycleFailure({ original });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(DesktopLifecycleFailure);
    expect(error._tag).toBe('DesktopLifecycleFailure');
    expect(error.name).toBe('DesktopLifecycleFailure');
    expect(error.original).toBe(original);
  });

  it('derives message and preserves identity for AgentDesktopProtocolError', () => {
    const cancelled = new AgentDesktopProtocolError({ cancelled: true });
    expect(cancelled).toBeInstanceOf(Error);
    expect(cancelled).toBeInstanceOf(AgentDesktopProtocolError);
    expect(cancelled._tag).toBe('AgentDesktopProtocolError');
    expect(cancelled.name).toBe('AgentDesktopProtocolError');
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.message).toBe('The agent-desktop command was cancelled.');

    const untrusted = new AgentDesktopProtocolError({ cancelled: false });
    expect(untrusted.cancelled).toBe(false);
    expect(untrusted.message).toBe('The agent-desktop command was not trustworthy.');
  });

  it('preserves tag, name, code, message, details, instanceof, and JSON shape for ComputerUseBackendError', () => {
    const error = new ComputerUseBackendError({
      code: 'fence_rejected',
      message: 'stale',
      details: { preExecution: true, authoritativeNextSequence: 4 },
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ComputerUseBackendError);
    expect(error._tag).toBe('ComputerUseBackendError');
    expect(error.name).toBe('ComputerUseBackendError');
    expect(error.code).toBe('fence_rejected');
    expect(error.message).toBe('stale');
    expect(error.details).toEqual({ preExecution: true, authoritativeNextSequence: 4 });
    const serialized = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;
    expect(serialized._tag).toBe('ComputerUseBackendError');
    expect(serialized.code).toBe('fence_rejected');
    expect(serialized.message).toBe('stale');
    expect(serialized.details).toEqual({ preExecution: true, authoritativeNextSequence: 4 });
  });
});
