import type { DelegationRequest, DelegationResult } from '@agimon-ai/po-session/delegation';
import { Deferred, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { runReviewAgent } from '../../src/services/reviewAgent';
import type { ReviewAgentBinding } from '../../src/services/reviewAgent/type';
import { createReviewLimiter, withReviewPermits } from '../../src/services/reviewLimiter';

function binding(answer?: (request: DelegationRequest) => Partial<DelegationResult> | Error) {
  const listeners = new Set<(event: DelegationResult) => void>();
  const cancel = vi.fn();
  const request = vi.fn(async (input: DelegationRequest) => {
    const outcome = answer?.(input);
    if (outcome instanceof Error) throw outcome;
    if (!outcome) return;
    for (const listener of listeners)
      listener({ requestId: input.requestId, runId: 'run', status: 'completed', ...outcome } as DelegationResult);
  });
  const value = {
    scope: {
      on: (_name: string, listener: (event: DelegationResult) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    service: { sessionId: 's', generation: 'g', request, cancel },
  } as unknown as ReviewAgentBinding;
  return { value, request, cancel, listeners };
}

const ask = { prompt: 'review', cwd: '/repo', timeoutMs: 1_000 };

describe('the review agent run', () => {
  it.each([undefined, 'other/model'])('rejects strict answers from %s', async (model) => {
    const { value } = binding(() => ({ model, output: 'ok' }));
    await expect(runReviewAgent(value, { ...ask, strictModel: true, model: 'p/m' })).rejects.toThrow(
      'different or missing model',
    );
  });

  it('asks an inline agent silently and returns its reply', async () => {
    const { value, request, listeners } = binding(() => ({ output: '{"violations":[]}' }));
    await expect(runReviewAgent(value, { ...ask, model: 'p/m' })).resolves.toBe('{"violations":[]}');
    expect(request.mock.calls[0]![0]).toMatchObject({
      agent: 'lint',
      inlineAgent: { systemPrompt: expect.any(String), tools: ['read', 'grep', 'find', 'ls'] },
      internal: true,
      purpose: 'background-review',
      model: 'p/m',
    });
    expect(listeners.size).toBe(0);
  });

  it('forwards thinking and timeout, leaving a missing override to Team without retrying', async () => {
    const { value, request } = binding(() => ({ output: 'ok' }));
    await runReviewAgent(value, { ...ask, model: 'google/flash:medium', timeoutMs: 180000 });
    expect(request.mock.calls[0][0]).toMatchObject({ model: 'google/flash:medium', timeoutMs: 180000 });
    await runReviewAgent(value, ask);
    expect(request.mock.calls[1][0]).not.toHaveProperty('model');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('rejects a run that did not complete, or completed with nothing to parse', async () => {
    await expect(runReviewAgent(binding(() => ({ status: 'timed_out', error: 'slow' })).value, ask)).rejects.toThrow(
      'slow',
    );
    await expect(runReviewAgent(binding(() => ({ status: 'failed' })).value, ask)).rejects.toThrow('ended failed');
    await expect(runReviewAgent(binding(() => ({ output: '' })).value, ask)).rejects.toThrow('ended completed');
    await expect(runReviewAgent(binding(() => new Error('no agent')).value, ask)).rejects.toThrow('no agent');
  });

  it.each(['finished', 'withdrawn'])('holds permits after cancellation acceptance until %s', async (end) => {
    const { value, request, cancel, listeners } = binding();
    const withdrawn = Deferred.makeUnsafe<void>();
    const invocation = { runExit: Effect.runPromiseExit };
    const controller = new AbortController();
    const local = createReviewLimiter();
    const host = createReviewLimiter();
    cancel.mockReturnValue({ status: 'accepted' });
    const job = withReviewPermits(
      local,
      host,
      controller.signal,
      (signal) => runReviewAgent({ ...value, withdrawn }, { ...ask, signal }, invocation),
      invocation,
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    controller.abort(new Error('cancelled'));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(local.status().active).toBe(1);
    expect(host.status().active).toBe(1);
    expect(listeners.size).toBe(1);
    if (end === 'finished') {
      const requestId = request.mock.calls[0]![0].requestId;
      for (const listener of listeners) listener({ requestId, runId: 'run', status: 'cancelled' });
    } else Deferred.doneUnsafe(withdrawn, Effect.void);
    await expect(job).rejects.toThrow('cancelled');
    expect(local.status().active).toBe(0);
    expect(host.status().active).toBe(0);
    expect(listeners.size).toBe(0);
  });

  it('ignores other runs and cancels its own run on abort', async () => {
    const { value, cancel, listeners } = binding();
    const controller = new AbortController();
    const pending = runReviewAgent(value, { ...ask, signal: controller.signal });
    for (const listener of listeners)
      listener({ requestId: 'someone-else', runId: 'x', status: 'completed', output: 'no' });
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Lint review cancelled.' }));
    expect(listeners.size).toBe(0);
    await expect(runReviewAgent(value, { ...ask, signal: controller.signal })).rejects.toThrow('stop');
  });
});
