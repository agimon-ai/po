import { describe, expect, it, vi } from 'vitest';

import type { PoApprovalPolicy, PoApprovalRequest, PoApprovalService } from '../../src/schemas/approval';
import { PO_APPROVAL_TEXT_LIMITS, parsePoApprovalPrompt } from '../../src/schemas/approvalPrompt';
import {
  APPROVAL_INPUT_LIMIT,
  type ExecutionApprovalBinding,
  requestExecutionApproval,
  checkExecutionApproval,
  commitExecutionApproval,
  type ApprovalGateInput,
  gateApproval,
  isUnattended,
  isApprovalUnavailable,
} from '../../src/services/approvalGate';

const describe_ = () => ({ title: 'Send email', summary: 'to a@b.c' });
const ask: PoApprovalPolicy = { requirement: 'ask', describe: describe_ };
const human: PoApprovalPolicy = { requirement: 'human', describe: describe_ };

function service() {
  const requests: PoApprovalRequest[] = [];
  const value: PoApprovalService = {
    async submit(request) {
      requests.push(request);
      return { id: `a${requests.length}` };
    },
    registerExecutor: () => () => undefined,
  };
  return { value, requests };
}

function input(overrides: Partial<ApprovalGateInput>): ApprovalGateInput {
  return {
    policy: ask,
    operation: { kind: 'tool', name: 'send' },
    input: {},
    arguments: { to: 'a@b.c' },
    sessionId: 's',
    toolCallId: 't',
    caller: 'main',
    service: undefined,
    ...overrides,
  };
}

describe('isUnattended', () => {
  it('uses host-set interaction and never elevates child or background callers', () => {
    expect(isUnattended({ caller: 'child', interaction: 'interactive' })).toBe(true);
    expect(isUnattended({ caller: 'fork-readonly', interaction: 'interactive' })).toBe(true);
    expect(isUnattended({ caller: 'main', background: true, interaction: 'interactive' })).toBe(true);
    expect(isUnattended({ caller: 'main', interaction: 'unattended' })).toBe(true);
    expect(isUnattended({ caller: 'main', interaction: 'interactive' })).toBe(false);
    expect(isUnattended({ caller: 'main' })).toBe(false);
    expect(isUnattended({})).toBe(false);
  });

  it('does not interpret opaque provenance labels', () => {
    for (const provenance of ['workflow', 'workflow-session', 'workflow-dispatcher', 'calendar', 'worktree']) {
      const context = { caller: 'main' as const, provenance };
      expect(isUnattended(context)).toBe(false);
    }
  });
});

describe('isApprovalUnavailable', () => {
  it.each([
    { caller: 'main', interaction: 'interactive', unavailable: false },
    { caller: 'main', interaction: 'unattended', unavailable: false },
    { interaction: 'unattended', unavailable: false },
    { caller: 'child', interaction: 'interactive', unavailable: true },
    { caller: 'child', interaction: 'unattended', unavailable: true },
    { caller: 'main', background: true, interaction: 'interactive', unavailable: true },
    { caller: 'main', background: true, interaction: 'unattended', unavailable: true },
  ] as const)('keeps human tool visibility aligned with request eligibility: %j', ({ unavailable, ...presence }) => {
    expect(isApprovalUnavailable(human, presence)).toBe(unavailable);
    expect(isApprovalUnavailable(ask, presence)).toBe(false);
    expect(isApprovalUnavailable(undefined, presence)).toBe(false);
  });
});

describe('gateApproval', () => {
  it('runs undeclared operations without asking', async () => {
    const approval = service();
    expect(await gateApproval(input({ policy: undefined, service: approval.value }))).toEqual({ ok: true });
    expect(approval.requests).toHaveLength(0);
  });

  it('runs without asking when applies returns false, and asks when it returns true', async () => {
    const seen: unknown[] = [];
    for (const applies of [false, true]) {
      const approval = service();
      const policy: PoApprovalPolicy = {
        ...ask,
        applies: async (value) => {
          seen.push(value);
          return applies;
        },
      };
      const result = await gateApproval(input({ policy, input: { target: 'x' }, service: approval.value }));
      expect(result).toMatchObject(applies ? { ok: false, pending: true } : { ok: true });
      expect(approval.requests).toHaveLength(applies ? 1 : 0);
    }
    expect(seen).toEqual([{ target: 'x' }, { target: 'x' }]);
  });

  it('marks the saved description owner-only from the policy, never from the package description', async () => {
    const spoof = { ...describe_(), ownerOnly: true as const };
    const plain = service();
    await gateApproval(input({ policy: { ...human, describe: () => spoof }, service: plain.value }));
    expect(plain.requests[0]!.description).not.toHaveProperty('ownerOnly');
    const owned = service();
    await gateApproval(input({ policy: { ...human, ownerOnly: true }, service: owned.value }));
    expect(owned.requests[0]!.description).toMatchObject({ ownerOnly: true });
  });

  it('asks the turn to end only when the policy waits for the decision, never from the package description', async () => {
    const spoof = { ...describe_(), waitForDecision: true as const };
    const plain = service();
    const kept = await gateApproval(input({ policy: { ...human, describe: () => spoof }, service: plain.value }));
    expect(plain.requests[0]!.description).not.toHaveProperty('waitForDecision');
    expect(kept).not.toHaveProperty('waitForDecision');
    expect(kept).toMatchObject({ reason: expect.stringContaining('Keep working') });
    const waiting = service();
    const yielded = await gateApproval(input({ policy: { ...human, waitForDecision: true }, service: waiting.value }));
    expect(waiting.requests[0]!.description).toMatchObject({ waitForDecision: true });
    expect(yielded).toMatchObject({ ok: false, pending: true, approvalId: 'a1', waitForDecision: true });
    expect(yielded).toMatchObject({ reason: expect.stringContaining('End this turn now.') });
    expect(yielded).not.toMatchObject({ reason: expect.stringContaining('Keep working') });
  });

  it('refuses a call whose applies check throws', async () => {
    const approval = service();
    const policy: PoApprovalPolicy = {
      ...ask,
      applies: () => {
        throw new Error('catalog gone');
      },
    };
    const result = await gateApproval(input({ policy, service: approval.value }));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('could not be checked for approval') });
    expect(result.ok === false && result.reason).toContain('Nothing ran');
    expect(approval.requests).toHaveLength(0);
  });

  it('reports cancellation when the call is aborted while applies runs', async () => {
    const approval = service();
    const controller = new AbortController();
    const policy: PoApprovalPolicy = {
      ...ask,
      applies: () => {
        controller.abort();
        return false;
      },
    };
    const result = await gateApproval(input({ policy, service: approval.value, signal: controller.signal }));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('was cancelled') });
  });

  it('skips applies for unattended ask calls', async () => {
    let called = false;
    const policy: PoApprovalPolicy = {
      ...ask,
      applies: () => {
        called = true;
        return true;
      },
    };
    expect(await gateApproval(input({ policy, caller: 'child', service: service().value }))).toEqual({ ok: true });
    expect(called).toBe(false);
  });
  it('records interactive calls and returns pending at once, with the saved arguments', async () => {
    for (const policy of [ask, human]) {
      const approval = service();
      const result = await gateApproval(input({ policy, service: approval.value }));
      expect(result).toMatchObject({ ok: false, pending: true, approvalId: 'a1' });
      expect(result.ok === false && result.reason).toContain('Nothing ran yet');
      expect(approval.requests[0]).toMatchObject({
        description: { title: 'Send email', summary: 'to a@b.c' },
        input: { to: 'a@b.c' },
        requirement: policy.requirement,
      });
    }
  });

  it('lets applicability inspect a detached positional patch without changing replay', async () => {
    const approval = service();
    const patch = { title: 'Original' };
    const result = await gateApproval(
      input({
        operation: { kind: 'codemode', name: 'calendar.update' },
        input: 'event-id',
        arguments: ['event-id', patch],
        argumentFormat: 'positional',
        policy: {
          ...human,
          applies(id, context) {
            expect(id).toBe('event-id');
            expect(context?.arguments).toEqual(['event-id', { title: 'Original' }]);
            const copy = context?.arguments[1] as typeof patch;
            copy.title = 'Not the replay';
            return true;
          },
        },
        service: approval.value,
      }),
    );
    expect(result).toMatchObject({ pending: true });
    expect(patch.title).toBe('Original');
    expect(approval.requests[0]?.input).toEqual(['event-id', { title: 'Original' }]);
  });

  it('detaches positional arguments and marks their format for replay', async () => {
    const approval = service();
    const args = ['event-id', { title: 'Changed' }];
    const result = await gateApproval(
      input({
        operation: { kind: 'codemode', name: 'calendar.update' },
        arguments: args,
        argumentFormat: 'positional',
        service: approval.value,
      }),
    );
    args[1] = { title: 'Changed again' };
    expect(result).toMatchObject({ pending: true });
    expect(approval.requests[0]).toMatchObject({
      input: ['event-id', { title: 'Changed' }],
      argumentFormat: 'positional',
    });
  });

  it('refuses a positional format on a tool or a non-array argument list', async () => {
    const approval = service();
    for (const overrides of [
      { operation: { kind: 'tool' as const, name: 'send' }, arguments: [] },
      { operation: { kind: 'codemode' as const, name: 'calendar.update' }, arguments: {} },
    ]) {
      expect(
        await gateApproval(input({ ...overrides, argumentFormat: 'positional', service: approval.value })),
      ).toMatchObject({ ok: false, reason: expect.stringContaining('Nothing ran') });
    }
    expect(approval.requests).toHaveLength(0);
  });

  it.each([{ caller: 'child' }, { background: true }, { interaction: 'unattended' }] as const)(
    'still runs ask unattended without queuing: %j',
    async (presence) => {
      const approval = service();
      expect(await gateApproval(input({ ...presence, service: approval.value }))).toEqual({ ok: true });
      expect(approval.requests).toHaveLength(0);
    },
  );

  it.each([{ caller: 'child' }, { background: true }] as const)(
    'refuses human calls from child or background execution even with a service: %j',
    async (presence) => {
      const approval = service();
      expect(await gateApproval(input({ ...presence, policy: human, service: approval.value }))).toMatchObject({
        ok: false,
        reason: expect.stringContaining('needs a person'),
        code: 'caller' in presence ? 'gate/subagent_refused' : 'gate/background_refused',
      });
      expect(approval.requests).toHaveLength(0);
    },
  );

  it.each(['main', undefined] as const)('queues unattended foreground human calls with caller %s', async (caller) => {
    const approval = service();
    const arguments_ = { to: 'a@b.c' };
    const result = await gateApproval(
      input({
        policy: human,
        caller,
        interaction: 'unattended',
        service: approval.value,
        arguments: arguments_,
      }),
    );
    arguments_.to = 'changed';
    expect(result).toMatchObject({ ok: false, pending: true, approvalId: 'a1' });
    expect(approval.requests).toEqual([
      expect.objectContaining({
        sessionId: 's',
        requirement: 'human',
        input: { to: 'a@b.c' },
      }),
    ]);
  });

  it.each(['interactive', 'unattended'] as const)(
    'fails closed for human without an approval service: %s',
    async (interaction) => {
      expect(await gateApproval(input({ policy: ask, interaction }))).toEqual({ ok: true });
      expect(await gateApproval(input({ policy: human, interaction }))).toMatchObject({
        ok: false,
        reason: expect.stringContaining('approvals are not available'),
        code: 'gate/service_unavailable',
      });
    },
  );

  it.each([ask, human])('records nothing for an aborted unattended call: $requirement', async (policy) => {
    const approval = service();
    const result = await gateApproval(
      input({ policy, interaction: 'unattended', service: approval.value, signal: AbortSignal.abort() }),
    );
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('cancelled'), code: 'gate/cancelled' });
    expect(approval.requests).toHaveLength(0);
  });

  it('refuses arguments that cannot be saved, without recording', async () => {
    const approval = service();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const value of [cyclic, { text: 'x'.repeat(APPROVAL_INPUT_LIMIT) }, 'é'.repeat(APPROVAL_INPUT_LIMIT / 2)]) {
      const result = await gateApproval(input({ service: approval.value, arguments: value }));
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('Nothing ran') });
      expect(result.ok === false && result.pending).toBeFalsy();
    }
    expect(approval.requests).toHaveLength(0);
  });

  it('submits a key from resolved arguments and forwards the service conflict code', async () => {
    const submit = vi.fn(async () => {
      throw Object.assign(new Error('already pending'), { code: 'draft_pending' });
    });
    const result = await gateApproval(
      input({
        policy: {
          ...human,
          resolve: () => [{ target: 'resolved' }],
          correlationId: (first) => JSON.stringify(first),
          conflictKey: (first, args) => {
            expect(first).toEqual({ target: 'resolved' });
            expect(args).toEqual([{ target: 'resolved' }]);
            return 'draft:resolved';
          },
          conflictCode: 'draft_pending',
        },
        service: { ...service().value, submit },
      }),
    );
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { target: 'resolved' },
        correlationId: JSON.stringify({ target: 'resolved' }),
        conflictKey: 'draft:resolved',
        conflictCode: 'draft_pending',
      }),
    );
    expect(result).toMatchObject({ ok: false, code: 'draft_pending' });
  });

  it('returns a refusal rather than throwing if the approval service fails', async () => {
    const service: PoApprovalService = {
      submit: async () => {
        throw new Error('closed');
      },
      registerExecutor: () => () => undefined,
    };
    await expect(gateApproval(input({ policy: human, service }))).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining('Nothing ran'),
    });
  });

  it('refuses when describe throws, without asking', async () => {
    const approval = service();
    const policy: PoApprovalPolicy = {
      requirement: 'ask',
      describe() {
        throw new Error('bad input');
      },
    };
    expect((await gateApproval(input({ policy, service: approval.value }))).ok).toBe(false);
    expect(approval.requests).toHaveLength(0);
  });

  it('bounds the description the person sees', async () => {
    const approval = service();
    const policy: PoApprovalPolicy = {
      requirement: 'ask',
      describe: () => ({ title: '', summary: 'x'.repeat(5000), details: [{ label: 'a', value: '' }] }),
    };
    await gateApproval(input({ policy, service: approval.value }));
    const description = approval.requests[0]?.description;
    expect(description?.title).toBe('send');
    expect(description?.summary.length).toBeLessThanOrEqual(600);
    expect(description?.details).toBeUndefined();
    expect(description).not.toHaveProperty('source');
  });

  it('keeps a bounded source label for the card and wire prompt', async () => {
    const approval = service();
    const policy: PoApprovalPolicy = {
      ...human,
      describe: () => ({ ...describe_(), source: `  Calendar ${'x'.repeat(60)}` }),
    };
    await gateApproval(input({ policy, service: approval.value }));
    const source = approval.requests[0]?.description.source;
    expect(source).toMatch(/^Calendar x+…$/u);
    expect(source).toHaveLength(PO_APPROVAL_TEXT_LIMITS.source);
    expect(
      parsePoApprovalPrompt({
        id: 'a1',
        toolCallId: 't',
        operation: { kind: 'tool', name: 'send' },
        requirement: 'human',
        ...approval.requests[0]?.description,
      })?.source,
    ).toBe(source);
  });

  it('keeps content verbatim, whitespace and all, and refuses oversize content rather than clipping it', async () => {
    const content = 'Line one\r\n\n  indented \t tab\nüñí 😀 \u00a0end  ';
    const approval = service();
    const policy: PoApprovalPolicy = {
      requirement: 'ask',
      describe: () => ({ title: 'Review', summary: '', content }),
    };
    await gateApproval(input({ policy, service: approval.value }));
    expect(approval.requests[0]?.description.content).toBe(content);

    const limit = PO_APPROVAL_TEXT_LIMITS.content;
    const fits: PoApprovalPolicy = {
      ...policy,
      describe: () => ({ title: 'Review', summary: '', content: 'x'.repeat(limit) }),
    };
    await gateApproval(input({ policy: fits, service: approval.value }));
    expect(approval.requests[1]?.description.content).toHaveLength(limit);

    const over: PoApprovalPolicy = {
      ...policy,
      describe: () => ({ title: 'Review', summary: '', content: 'x'.repeat(limit + 1) }),
    };
    const refused = await gateApproval(input({ policy: over, service: approval.value }));
    expect(refused).toMatchObject({ ok: false, reason: expect.stringContaining('content is longer than') });
    expect(approval.requests).toHaveLength(2);
  });
});

describe('parsePoApprovalPrompt', () => {
  const prompt = {
    id: 'a1',
    toolCallId: 't',
    operation: { kind: 'codemode', name: 'browser.approveFormText' },
    requirement: 'human',
    title: 'Review browser text',
    summary: '',
  };

  it('carries content exactly and leaves it out when absent', () => {
    expect(parsePoApprovalPrompt({ ...prompt, content: ' a\n\nb ' })?.content).toBe(' a\n\nb ');
    expect(parsePoApprovalPrompt(prompt)).not.toHaveProperty('content');
  });

  it('accepts the host-owned grant kind and rejects an unknown kind', () => {
    const grant = { ...prompt, operation: { kind: 'grant', name: 'browser.fill' } };
    expect(parsePoApprovalPrompt(grant)?.operation).toEqual({ kind: 'grant', name: 'browser.fill' });
    expect(parsePoApprovalPrompt({ ...prompt, operation: { kind: 'other', name: 'x' } })).toBeUndefined();
  });

  it('keeps required evidence and report metadata for durable pinning', async () => {
    const approval = service();
    const report = { path: 'review/report.html', label: 'Report' };
    const policy: PoApprovalPolicy = { ...human, describe: () => ({ ...describe_(), report, evidenceRequired: true }) };
    await gateApproval(input({ policy, service: approval.value }));
    expect(approval.requests[0]?.description).toMatchObject({ report, evidenceRequired: true });
  });
  it('keeps multiple references in the approval description and wire prompt', async () => {
    const artifacts = [
      { path: 'screenshots/visible.jpeg', label: 'Visible area screenshot' },
      { path: 'screenshots/full.jpeg', label: 'Full-page screenshot' },
    ];
    const approval = service();
    const policy: PoApprovalPolicy = { ...human, describe: () => ({ ...describe_(), artifacts }) };
    expect(await gateApproval(input({ policy, service: approval.value }))).toMatchObject({ pending: true });
    expect(approval.requests[0]?.description.artifacts).toEqual(artifacts);
    expect(parsePoApprovalPrompt({ ...prompt, ...approval.requests[0]?.description })?.artifacts).toEqual(artifacts);
  });

  it.each([
    '/private/file',
    'https://example.test/file',
    '../file',
    './file',
    'screenshots/../file',
    'host/file',
    'bad\\path',
  ])('rejects artifact references outside the session: %s', (path) => {
    expect(parsePoApprovalPrompt({ ...prompt, artifacts: [{ path, label: 'Screenshot' }] })).toBeUndefined();
  });
  it('rejects oversize content', () => {
    expect(
      parsePoApprovalPrompt({ ...prompt, content: 'x'.repeat(PO_APPROVAL_TEXT_LIMITS.content + 1) }),
    ).toBeUndefined();
  });

  it('saves the policy-resolved arguments and describes from them with the full argument list', async () => {
    const approval = service();
    const seen: unknown[] = [];
    const policy: PoApprovalPolicy = {
      ...human,
      resolve: (args) => [...args, { reviewed: true }],
      describe: (value, context) => {
        seen.push([value, context?.arguments]);
        return { title: 't', summary: 's' };
      },
    };
    const result = await gateApproval(
      input({
        policy,
        input: 'id',
        arguments: ['id', { a: 1 }],
        argumentFormat: 'positional',
        operation: { kind: 'codemode', name: 'ns.m' },
        service: approval.value,
      }),
    );
    expect(result).toMatchObject({ pending: true });
    expect(seen).toEqual([['id', ['id', { a: 1 }, { reviewed: true }]]]);
    expect(approval.requests[0]!.input).toEqual(['id', { a: 1 }, { reviewed: true }]);
  });

  it('refuses a call whose policy cannot resolve it, before anything is saved', async () => {
    const approval = service();
    const policy: PoApprovalPolicy = {
      ...human,
      resolve: () => {
        throw new Error('not shown in full.');
      },
    };
    const result = await gateApproval(input({ policy, service: approval.value }));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('not shown in full. Nothing ran.') });
    expect(approval.requests).toHaveLength(0);
  });
});

it('pins an owner grant to the exact execution and spends only the matching receipt', async () => {
  const binding: ExecutionApprovalBinding = {
    sessionId: 's',
    attemptId: 'try',
    actionDigest: 'a'.repeat(64),
    requestingPersonId: 'person',
    callingHost: { networkId: 'n', hostId: 'source' },
    destinationHost: { networkId: 'n', hostId: 'target' },
    workspaceId: 'w',
    kind: 'workflow',
    revision: 'v1',
    capabilities: ['read'],
    durationMs: 1000,
    dataExposure: 'selected files',
    crossPerson: true,
  };
  const { value, requests } = service();
  expect(await requestExecutionApproval(undefined, binding)).toMatchObject({
    ok: false,
    code: 'gate/service_unavailable',
  });
  expect(await requestExecutionApproval(value, binding)).toMatchObject({ pending: true, approvalId: 'a1' });
  const request = requests[0]!;
  expect(request).toMatchObject({ requirement: 'human', description: { ownerOnly: true } });
  expect(JSON.parse(request.description.content!)).toEqual(binding);
  expect(await checkExecutionApproval(value, binding, 'a1')).toBe(false);
  const key = { ...(request.input as object), approvalId: 'a1' };
  let minted = true;
  const restored: PoApprovalService = {
    ...value,
    async checkHookGrants(keys, options) {
      expect(options?.requireInteractiveOwner).toBe(true);
      return [minted && JSON.stringify(keys[0]) === JSON.stringify(key)];
    },
    async commitHookGrants(keys, options) {
      if (!(await this.checkHookGrants!(keys, options))[0]) return false;
      minted = false;
      return true;
    },
  };
  for (const change of [
    { attemptId: 'other' },
    { actionDigest: 'b'.repeat(64) },
    { requestingPersonId: 'other' },
    { callingHost: binding.destinationHost },
    { destinationHost: binding.callingHost },
    { workspaceId: 'other' },
    { revision: 'v2' },
    { capabilities: ['write'] },
    { durationMs: 2000 },
    { dataExposure: 'all files' },
    { crossPerson: false },
  ])
    expect(await commitExecutionApproval(restored, { ...binding, ...change }, 'a1')).toBe(false);
  expect(await commitExecutionApproval(restored, binding, 'a2')).toBe(false);
  expect(await checkExecutionApproval(restored, JSON.parse(JSON.stringify(binding)), 'a1')).toBe(true);
  expect(await commitExecutionApproval(restored, binding, 'a1')).toBe(true);
  expect(await commitExecutionApproval(restored, binding, 'a1')).toBe(false);
});
