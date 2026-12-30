import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import type { PoReviewService } from '@agimon-ai/po-core/review';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope, type LoadedServerPackage } from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGuardCheckpointStore, type GuardTargetCheckpoint } from '../../src/services/guardCheckpoint';
import { createReviewService } from '../../src/services/review';
import { createReviewGuardService } from '../../src/services/reviewGuard';
import { createReviewsConfigLoader } from '../../src/services/reviewsConfig';

const testPrompts = createModelPromptService({
  layers: { read: async () => ({}), write: async () => undefined } as never,
  writable: true,
});

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Step 10 end-to-end guardrail proof (email before-guard + browser comment after-guard & submit-gate)', () => {
  it('runs real review + reviewGuard flows end-to-end with broken code plugins ignored and zero draft leaks', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-e2e-'));
    tempDirs.push(cwd);
    const SECRET = 'CONFIDENTIAL_EMAIL_BODY_7744';

    await fs.writeFile(
      path.join(cwd, 'po-lint.config.yaml'),
      `
plugins:
  - ./non-existent-broken-plugin.mjs
reviews:
  file-change:
    match: { subject: files.edit }
    severity: error
    before: Check edits.
  email-external:
    match: { subject: email.send, facts: { to: "*@external.com" } }
    severity: error
    escalateAfter: 2
    before: Ensure external emails are polite and concise.
  linkedin-comment:
    match: { subject: browser.comment, facts: { origin: "https://www.linkedin.com" } }
    severity: error
    after: Ensure the rendered LinkedIn comment has no placeholder text.
`,
      'utf8',
    );

    const files = createNodePlatform().env(cwd);
    const loader = createReviewsConfigLoader({ fs: files, cwd });
    let failCount = 0;
    const review = createReviewService({
      prompts: () => testPrompts,
      execution: {
        sessionId: 'e2e-1',
        cwd,
        model: { provider: 'openai', id: 'gpt-5' },
        session: {} as never,
        textCompletion: { available: () => true, complete: vi.fn() },
        toolCompletion: {
          complete: vi.fn(async (_model, req) => {
            const payload = JSON.parse(req.input) as { subject: string; phase: string; text: string };
            if (payload.subject === 'files.edit') {
              return {
                toolCalls: [
                  {
                    id: 'tc-file',
                    name: 'return_result',
                    arguments: { findings: [{ ruleId: 'file-change', message: 'Unsafe edit.' }] },
                  },
                ],
                usage: { totalTokens: 20 },
              };
            }
            if (payload.subject === 'email.send' && failCount < 2) {
              failCount += 1;
              return {
                toolCalls: [
                  {
                    id: `tc-${failCount}`,
                    name: 'return_result',
                    arguments: { findings: [{ ruleId: 'email-external', message: 'Tone too abrupt.' }] },
                  },
                ],
                usage: { totalTokens: 20 },
              };
            }
            if (payload.subject === 'browser.comment' && payload.phase === 'after' && payload.text.includes('TODO')) {
              return {
                toolCalls: [
                  {
                    id: 'tc-after',
                    name: 'return_result',
                    arguments: { findings: [{ ruleId: 'linkedin-comment', message: 'Remove TODO placeholder.' }] },
                  },
                ],
                usage: { totalTokens: 20 },
              };
            }
            return {
              toolCalls: [{ id: 'tc-ok', name: 'return_result', arguments: { findings: [] } }],
              usage: { totalTokens: 15 },
            };
          }),
        },
      },
      loadConfig: (sig) => loader.load(sig),
      fs: files,
      fallback: 'configured',
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    const checkpoints = createGuardCheckpointStore({
      path,
      fs: files,
      baseDirectory: path.join(cwd, 'guards'),
      sessionId: 'e2e-1',
    });
    const guard = createReviewGuardService({ sessionId: 'e2e-1', review, checkpoints });

    // Consumer hooks (demonstrating <50 LOC for email + LinkedIn comment + submit flows!)
    const operation = { kind: 'codemode', name: 'files.edit' } as const;
    const edit = await guard.before({
      owner: '@agimon-ai/po-file-edit',
      event: { operation, callId: 'file', args: [{ path: 'a.ts' }], argsLossy: false },
      subject: operation.name,
      target: { key: 'a.ts' },
      facts: { path: 'a.ts' },
      content: { text: 'change' },
    });
    expect(edit).toMatchObject({ block: { code: 'review/hard-block' } });

    const emailBefore = await guard.before({
      owner: '@agimon-ai/po-agent-lint',
      event: { operation: { kind: 'tool', name: 'email.send' }, callId: 'e1', args: [], argsLossy: false },
      subject: 'email.send',
      target: { key: 'email:1', pinnedFields: { to: 'partner@external.com' } },
      facts: { to: 'partner@external.com' },
      content: { text: SECRET },
    });
    expect(emailBefore).toMatchObject({ block: { code: 'review/rejected' } });

    const emailEscalate = await guard.before({
      owner: '@agimon-ai/po-agent-lint',
      event: { operation: { kind: 'tool', name: 'email.send' }, callId: 'e2', args: [], argsLossy: false },
      subject: 'email.send',
      target: { key: 'email:1', pinnedFields: { to: 'partner@external.com' } },
      facts: { to: 'partner@external.com' },
      content: { text: SECRET },
    });
    expect(emailEscalate?.approval?.requirement).toBe('human');
    expect((await emailEscalate!.approval!.describe()).content).toContain(SECRET);

    // LinkedIn comment after-guard holds TODO draft, then clean revision allows separate submit approval
    const editOk = await guard.before({
      owner: '@agimon-ai/po-agent-lint',
      event: { operation: { kind: 'codemode', name: 'browser.fill' }, callId: 'b1', args: [], argsLossy: false },
      subject: 'browser.comment',
      target: { key: 'li:post-1' },
      facts: { origin: 'https://www.linkedin.com' },
      content: { text: 'TODO draft' },
      kind: 'edit',
    });
    expect(editOk?.lockArgs).toBe(true);

    const afterBad = await guard.after({
      owner: '@agimon-ai/po-agent-lint',
      event: {
        operation: { kind: 'codemode', name: 'browser.fill' },
        callId: 'b1',
        args: [],
        outcome: 'executed',
        capture: async () => ({ facts: { origin: 'https://www.linkedin.com' }, content: { text: 'TODO draft' } }),
      },
      subject: 'browser.comment',
      target: { key: 'li:post-1' },
    });
    expect(afterBad).toMatchObject({ block: { code: 'review/after-rejected' } });

    // Submit blocked while held
    const submitHeld = await guard.before({
      owner: '@agimon-ai/po-agent-lint',
      event: { operation: { kind: 'codemode', name: 'browser.click' }, callId: 'b2', args: [], argsLossy: false },
      subject: 'browser.comment',
      target: { key: 'li:post-1' },
      facts: { origin: 'https://www.linkedin.com' },
      content: { text: 'TODO draft' },
      kind: 'submit',
      submitPolicy: 'separate-submit-approval',
    });
    expect(submitHeld).toMatchObject({ block: { code: 'review/target-held' } });

    // Clean revision clears hold -> submit requests separate human approval
    await guard.after({
      owner: '@agimon-ai/po-agent-lint',
      event: {
        operation: { kind: 'codemode', name: 'browser.fill' },
        callId: 'b3',
        args: [],
        outcome: 'executed',
        capture: async () => ({
          facts: { origin: 'https://www.linkedin.com' },
          content: { text: 'Thoughtful comment.' },
        }),
      },
      subject: 'browser.comment',
      target: { key: 'li:post-1' },
    });
    const submitApproved = await guard.before({
      owner: '@agimon-ai/po-agent-lint',
      event: { operation: { kind: 'codemode', name: 'browser.click' }, callId: 'b4', args: [], argsLossy: false },
      subject: 'browser.comment',
      target: { key: 'li:post-1' },
      facts: { origin: 'https://www.linkedin.com' },
      content: { text: 'Thoughtful comment.' },
      kind: 'submit',
      submitPolicy: 'separate-submit-approval',
    });
    expect(submitApproved?.approval?.requirement).toBe('human');

    // Verify 0 secret bytes persisted to guard checkpoints
    const guardFiles = await fs.readdir(path.join(cwd, 'guards', 'e2e-1'));
    for (const file of guardFiles) {
      const text = await fs.readFile(path.join(cwd, 'guards', 'e2e-1', file), 'utf8');
      expect(text).not.toContain(SECRET);
    }
  });
});

it.each(['match', 'review', 'grant status', 'capacity', 'write', 'capture', 'telemetry', 'approved edit'] as const)(
  'dispatches safely when guard %s fails',
  async (failure) => {
    const secret = 'PRIVATE_DRAFT';
    const unavailable = new Error(secret);
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guard-dispatch-'));
    tempDirs.push(cwd);
    const platform = createNodePlatform();
    const checkpoints = createGuardCheckpointStore({
      path,
      fs: platform.env(cwd),
      baseDirectory: cwd,
      sessionId: 's1',
    });
    const owner = '@test/guard';
    const target = { key: 'draft' };
    const review: PoReviewService = {
      sessionId: 's1',
      matchRules: vi.fn<PoReviewService['matchRules']>().mockResolvedValue({
        status: 'loaded',
        policyReadable: true,
        policyRevision: 'r1',
        rules: [],
        rendered: false,
      }),
      review: vi.fn<PoReviewService['review']>().mockResolvedValue({ status: 'reviewed', findings: [] }),
    };
    const telemetry: unknown[] = [];
    const guard = createReviewGuardService({
      sessionId: 's1',
      checkpoints,
      review,
      grantDecisionStatus: async () => {
        throw unavailable;
      },
      onTelemetry: (event, fields) => {
        telemetry.push({ event, fields });
        if (failure === 'telemetry') throw unavailable;
      },
    });
    const request = {
      owner,
      target,
      subject: 'draft.edit',
      facts: {},
      content: { text: secret },
      kind: 'edit',
    } as const;
    const call = { operation: { kind: 'tool', name: 'edit' }, callId: 'c1', args: [] } as const;
    if (failure === 'grant status') {
      vi.mocked(review.review).mockResolvedValueOnce({
        status: 'reviewed',
        findings: [{ ruleId: 'human', phase: 'before', severity: 'human', message: 'Check' }],
      });
      const gate = await guard.before({ ...request, event: { ...call, argsLossy: false } });
      await guard.after({
        ...request,
        event: {
          ...call,
          outcome: 'pending',
          beforeMeta: gate?.meta,
          pendingApproval: { approvalId: 'a1', pin: gate!.approval!.pin },
        },
      });
    }
    if (failure === 'capacity') {
      const entry = { state: 'held', policyRevision: 'r1', attempts: 0, updatedAt: 0 } satisfies Omit<
        GuardTargetCheckpoint,
        'targetKey'
      >;
      await Promise.all(
        Array.from({ length: 256 }, (_, i) => checkpoints.upsertTarget(owner, { ...entry, targetKey: `held-${i}` })),
      );
    }
    if (failure === 'match') vi.mocked(review.matchRules).mockRejectedValueOnce(unavailable);
    if (failure === 'review') vi.mocked(review.review).mockRejectedValueOnce(unavailable);
    if (failure === 'write') vi.spyOn(checkpoints, 'upsertTarget').mockRejectedValueOnce(unavailable);
    if (failure === 'approved edit') {
      vi.mocked(review.review).mockResolvedValueOnce({
        status: 'reviewed',
        findings: [{ ruleId: 'human', phase: 'before', severity: 'human', message: 'Check' }],
      });
    }
    const perform = vi.fn(async () => 'edited');
    const commitAll = vi.fn(async () => {
      expect(await checkpoints.getTarget(owner, target.key)).toMatchObject({
        state: 'pendingEdit',
        policyRevision: 'r1',
      });
      expect(perform).not.toHaveBeenCalled();
      return true;
    });
    const onError = vi.fn();
    const hostScope = await PoServerScope.open('host');
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
    const scope = await PoServerScope.open('session', hostScope);
    const declaration: LoadedServerPackage['declaration'] = {
      packageName: owner,
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'default', layer: 'default' }],
    };
    const host = new HeadlessHost(scope, {
      candidates: [declaration],
      selection: { preset: 'default', activeLayers: [], domains: [] },
      context: (selection) => ({ selection, sessionId: 's1' }) as never,
      applyTools: () => undefined,
      applyResources: () => undefined,
      onError,
    });
    const plugin = defineEffectServerPlugin({
      name: owner,
      session: {
        contributions: {},
        roots: [
          defineRoot(
            Effect.gen(function* () {
              const agent = yield* PoHeadlessHost;
              agent.registerHook({ event: 'operation_before', handle: (event) => guard.before({ ...request, event }) });
              agent.registerHook({
                event: 'operation_after',
                handle: (event) =>
                  guard.after({
                    ...request,
                    event: {
                      ...event,
                      ...(failure === 'capture'
                        ? {
                            capture: async () => {
                              throw unavailable;
                            },
                          }
                        : {}),
                    },
                  }),
              });
            }),
            { inject: [PoHeadlessHost] },
          ),
        ],
      },
    });
    host.setAvailableSources([owner]);
    let result;
    try {
      await scope.bind(PoHeadlessHost, host);
      await scope.bind(PO_APPROVAL_CONTRACT, {
        submit: vi.fn(async () => ({ id: 'a1' })),
        registerExecutor: () => () => undefined,
        checkHookGrants: async (keys) => keys.map(() => true),
        commitHookGrants: commitAll,
      });
      await scope.install([{ plugin, declaration }]);
      await host.select({});
      result = await host.runOperation(call, perform);
    } finally {
      await scope.dispose();
      await hostScope.dispose();
    }
    if (failure === 'approved edit') {
      expect(result).toMatchObject({ status: 'executed', value: 'edited' });
      expect(commitAll).toHaveBeenCalledOnce();
    } else if (failure === 'capture') {
      expect(result).toMatchObject({ status: 'executed', failureCode: 'review/after-unavailable' });
      expect(await checkpoints.getTarget(owner, target.key)).toMatchObject({ state: 'held' });
    } else if (failure === 'telemetry') {
      expect(result).toMatchObject({ status: 'executed' });
      expect(await checkpoints.getTarget(owner, target.key)).toMatchObject({ state: 'clean' });
    } else {
      expect(result).toMatchObject({
        status: 'blocked',
        code:
          failure === 'write' || failure === 'capacity' ? 'review/checkpoint-unavailable' : 'review/guard-unavailable',
      });
      expect(perform).not.toHaveBeenCalled();
    }
    expect(onError).not.toHaveBeenCalled();
    if (failure !== 'approved edit') expect(commitAll).not.toHaveBeenCalled();
    expect(JSON.stringify({ result, telemetry })).not.toContain(secret);
  },
);
