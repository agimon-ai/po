import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createToolContinuation, isBashSequenceEnvelope } from '../../src/services/toolContinuation';

const parameters = Type.Object({
  command: Type.Array(Type.String({ minLength: 1, maxLength: 65_536 }), { minItems: 1 }),
});
const stage = { toolCallId: 'sequence:1', toolName: 'bash', args: { command: 'pwd' } };

function fixture() {
  const beforeTool = vi.fn().mockResolvedValue(undefined);
  const afterTool = vi.fn().mockResolvedValue(undefined);
  const authorize = vi.fn();
  const assertAvailable = vi.fn();
  const lifetime = new AbortController();
  const continuation = createToolContinuation({
    toolName: 'bash',
    parameters,
    beforeTool,
    afterTool,
    authorize,
    assertAvailable,
    lifecycleSignal: lifetime.signal,
  });
  return { continuation, beforeTool, afterTool, authorize, assertAvailable, lifetime };
}

describe('retained tool continuation', () => {
  it('admits individual strings, applies mutations, and returns detached arguments', async () => {
    const current = fixture();
    const patched = { command: 'echo patched' };
    current.beforeTool.mockResolvedValue({ args: patched });
    const args = await current.continuation.admit(stage);
    expect(current.beforeTool.mock.calls[0]![0].args).toEqual({ command: 'pwd' });
    expect(args).toEqual(patched);
    args.command = 'changed';
    expect(patched.command).toBe('echo patched');
    expect(current.authorize).toHaveBeenCalledTimes(2);
  });

  it('rejects envelopes, invalid patches and denial before execution', async () => {
    const current = fixture();
    await expect(current.continuation.admit({ ...stage, args: { command: ['pwd'] } })).rejects.toThrow(
      'single-command',
    );
    await expect(current.continuation.admit({ ...stage, toolName: 'other' })).rejects.toThrow('identity');
    expect(current.beforeTool).not.toHaveBeenCalled();
    current.beforeTool.mockResolvedValue({ block: { reason: 'denied' } });
    await expect(current.continuation.admit(stage)).rejects.toMatchObject({
      message: 'denied',
      code: 'approval_denied',
    });
    current.beforeTool.mockResolvedValue({ args: { command: ['unsafe replacement'] } });
    await expect(current.continuation.admit(stage)).rejects.toThrow('single-command');
    current.beforeTool.mockResolvedValue({ args: { command: '' } });
    await expect(current.continuation.admit(stage)).rejects.toThrow('single-command');
    current.beforeTool.mockResolvedValue({ args: { command: 'x'.repeat(65_537) } });
    await expect(current.continuation.admit(stage)).rejects.toThrow('single-command');
    expect(isBashSequenceEnvelope('bash', { command: ['pwd'] })).toBe(true);
    expect(isBashSequenceEnvelope('other', { command: ['pwd'] })).toBe(false);
  });

  it('rechecks lifetime, authorization and availability after asynchronous hooks', async () => {
    const current = fixture();
    current.beforeTool.mockImplementation(async () => {
      current.lifetime.abort();
    });
    await expect(current.continuation.admit(stage)).rejects.toThrow();
    const next = fixture();
    next.authorize
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error('revoked');
      });
    await expect(next.continuation.admit(stage)).rejects.toThrow('revoked');
    const disposed = fixture();
    disposed.assertAvailable.mockImplementation(() => {
      throw new Error('closed');
    });
    await expect(disposed.continuation.admit(stage)).rejects.toThrow('closed');
    expect(disposed.beforeTool).not.toHaveBeenCalled();
  });

  it('uses the sequence signal, without retaining an originating call signal', async () => {
    const current = fixture();
    await current.continuation.admit(stage);
    const signal = new AbortController();
    signal.abort();
    await expect(current.continuation.admit({ ...stage, signal: signal.signal })).rejects.toThrow();
    await expect(current.continuation.admit(stage)).resolves.toEqual(stage.args);
  });

  it('finalizes content and details and drops original component-only payloads', async () => {
    const current = fixture();
    current.afterTool.mockResolvedValue({ content: [{ type: 'text', text: 'redacted' }], details: { tail: 'safe' } });
    const result = await current.continuation.finalize({
      ...stage,
      result: {
        content: [{ type: 'text', text: 'secret' }],
        details: { tail: 'secret', app: 'private' },
        structuredContent: { secret: true },
        _meta: { secret: true },
        isError: true,
      },
    });
    expect(result).toEqual({ content: [{ type: 'text', text: 'redacted' }], details: { tail: 'safe' }, isError: true });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(current.afterTool.mock.calls[0]![0].args).toEqual(stage.args);
    current.afterTool.mockRejectedValue(new Error('policy unavailable'));
    await expect(current.continuation.finalize({ ...stage, result: { content: [] } })).rejects.toThrow(
      'policy unavailable',
    );
  });
});
