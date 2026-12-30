import { AsyncLocalStorage } from 'node:async_hooks';

import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  DelegationRequestSchema,
  DelegationResultSchema,
  InlineAgentSchema,
  PO_TEAM_INLINE_RUN_EVENT,
  TeamInlineRunEventSchema,
  type TeamInlineRunEvent,
} from '../../src/exports/delegation';

describe('delegation contract', () => {
  it('validates inline run lifecycle events without child contents', () => {
    const event = { sessionId: 'session-1', runId: 'run-1', status: 'running' };
    for (const status of ['running', 'completed', 'failed', 'stopped']) {
      expect(Check(TeamInlineRunEventSchema, { ...event, status })).toBe(true);
    }
    for (const invalid of [
      { ...event, sessionId: '' },
      { ...event, runId: '' },
      { ...event, status: 'unknown' },
      { ...event, output: 'private result' },
    ]) {
      expect(Check(TeamInlineRunEventSchema, invalid)).toBe(false);
    }
  });

  it('dispatches inline run observations synchronously in the calling async context', async () => {
    const context = await PoServerScope.open('session');
    const scope = new AsyncLocalStorage<string>();
    const received: TeamInlineRunEvent[] = [];
    const stop = context.on(PO_TEAM_INLINE_RUN_EVENT, (event) => {
      expect(scope.getStore()).toBe('phase-1');
      received.push(event);
    });
    try {
      await scope.run('phase-1', async () => {
        await Promise.resolve();
        context.emit(PO_TEAM_INLINE_RUN_EVENT, { sessionId: 'session-1', runId: 'run-1', status: 'running' });
        expect(received).toHaveLength(1);
      });
    } finally {
      stop();
      await context.dispose();
    }
  });

  it('accepts only the explicit optional background review purpose', () => {
    const request = { requestId: 'r', taskId: 1, agent: 'lint', prompt: 'Review', cwd: '/tmp' };
    expect(Check(DelegationRequestSchema, request)).toBe(true);
    expect(Check(DelegationRequestSchema, { ...request, purpose: 'background-review' })).toBe(true);
    expect(Check(DelegationRequestSchema, { ...request, purpose: 'other' })).toBe(false);
  });

  it('validates strict model selection and canonical model attribution', () => {
    const request = { requestId: 'r', taskId: 1, agent: 'worker', prompt: 'Review', cwd: '/tmp', model: 'p/exact' };
    expect(Check(DelegationRequestSchema, { ...request, strictModel: true })).toBe(true);
    expect(Check(DelegationRequestSchema, { ...request, strictModel: 'true' })).toBe(false);
    const result = { requestId: 'r', runId: 'run', status: 'completed', model: 'p/exact' };
    expect(Check(DelegationResultSchema, result)).toBe(true);
    expect(Check(DelegationResultSchema, { ...result, model: '' })).toBe(false);
  });

  it('validates the optional inline agent at the shared foundation boundary', () => {
    expect(Check(InlineAgentSchema, { systemPrompt: '' })).toBe(false);
    expect(
      Check(DelegationRequestSchema, {
        requestId: 'request-1',
        taskId: 1,
        agent: 'explorer',
        inlineAgent: { systemPrompt: 'Inspect schemas only.' },
        prompt: 'Inspect the package',
        cwd: '/tmp',
      }),
    ).toBe(true);
  });
});
