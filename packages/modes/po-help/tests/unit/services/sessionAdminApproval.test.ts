import {
  APPROVAL_INPUT_LIMIT,
  boundApprovalDescription,
  gateApproval,
  PO_APPROVAL_TEXT_LIMITS,
  type PoApprovalRequest,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import type { SessionAdminHostService, SessionAdminRequest, SessionAdminResolved } from '@agimon-ai/po-core/help';
import { describe, expect, it, vi } from 'vitest';

import {
  parseReviewed,
  sessionAdminApproval,
  sessionDomainsApproval,
} from '../../../src/services/sessionAdminApproval';

function makeHost(override: Partial<SessionAdminResolved> = {}) {
  const resolve = vi.fn(async (request: SessionAdminRequest): Promise<SessionAdminResolved> => ({
    name: request.name,
    workspaceId: request.workspaceId ?? 'ws-current',
    workspaceName: request.workspaceId ? 'Target Workspace' : 'Current Workspace',
    ...(request.profile === undefined ? {} : { profile: request.profile }),
    assistant: request.assistant ?? false,
    ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
    fingerprint: 'fp-v1',
    ...override,
  }));
  const host: SessionAdminHostService = {
    listWorkspaces: vi.fn(async () => []),
    resolve,
    create: vi.fn(async () => ({ sessionId: 'new-session' })),
    markAssistant: vi.fn(async () => undefined),
    prompt: vi.fn(async () => undefined),
    listSessions: vi.fn(async () => []),
    resolveDomains: vi.fn(async (request) => ({
      ...request,
      sessionName: 'Design work',
      workspaceId: 'ws-target',
      workspaceName: 'Target Workspace',
      currentDomains: ['development'],
    })),
    setDomains: vi.fn(async () => ({ status: 'accepted' as const })),
  };
  return { host, resolve };
}

function makeApprovalService() {
  const submitted: PoApprovalRequest[] = [];
  const service: PoApprovalService = {
    submit: vi.fn(async (request: PoApprovalRequest) => {
      submitted.push(request);
      return { id: `approval-${submitted.length}` };
    }),
    registerExecutor: vi.fn(() => () => undefined),
  };
  return { service, submitted };
}

describe('sessionAdminApproval', () => {
  it('declares durable human approval with verified host-owner enforcement', () => {
    const { host } = makeHost();
    const policy = sessionAdminApproval(host, () => undefined);
    expect(policy.requirement).toBe('human');
    expect(policy.ownerOnly).toBe(true);
    expect(policy.verifyDevice).toBe(true);
    expect(policy.environmentIndependent).toBeUndefined();
  });

  it('resolves ordinary session defaults and describes them without re-querying host', async () => {
    const { host, resolve } = makeHost();
    const policy = sessionAdminApproval(host, () => undefined);

    const resolvedArgs = await policy.resolve!([{ name: '  Frontend Developer  ' }]);
    expect(resolve).toHaveBeenCalledExactlyOnceWith({
      name: 'Frontend Developer',
      assistant: false,
    });
    expect(resolvedArgs).toEqual([
      {
        name: 'Frontend Developer',
        workspaceId: 'ws-current',
        workspaceName: 'Current Workspace',
        assistant: false,
        fingerprint: 'fp-v1',
      },
    ]);

    const description = await policy.describe(resolvedArgs[0], { arguments: resolvedArgs });
    expect(resolve).toHaveBeenCalledOnce();
    expect(description).toEqual({
      source: 'Session admin',
      title: 'Create session',
      summary:
        'Creates a new independent ordinary session in the reviewed workspace. It will not be designated as a trusted assistant.',
      details: [
        { label: 'Session name', value: 'Frontend Developer' },
        { label: 'Destination', value: 'Current Workspace' },
        { label: 'Workspace ID', value: 'ws-current' },
        { label: 'Profile', value: 'Workspace default' },
        { label: 'Trusted status', value: 'Ordinary session' },
        { label: 'Initial prompt', value: 'No initial prompt.' },
      ],
    });
    expect(description.content).toBeUndefined();
    expect(boundApprovalDescription(description, 'sessionAdmin.create')).toEqual(description);
  });

  it('describes trusted assistant creation with autonomous warning and verbatim prompt', async () => {
    const prompt = 'Review the frontend test failures.\n\n  1. Keep formatting intact\t(tab).';
    const { host } = makeHost();
    const policy = sessionAdminApproval(host, () => undefined);

    const resolvedArgs = await policy.resolve!([
      {
        name: 'Frontend Developer',
        workspaceId: 'ws-frontend',
        profile: 'developer',
        assistant: true,
        prompt,
      },
    ]);
    const description = await policy.describe(resolvedArgs[0], { arguments: resolvedArgs });

    expect(description.source).toBe('Session admin');
    expect(description.title).toBe('Create trusted assistant session');
    expect(description.summary).toContain('trusted assistant');
    expect(description.summary).toContain('autonomously');
    expect(description.summary).toContain('host owner');
    expect(description.details).toEqual([
      { label: 'Session name', value: 'Frontend Developer' },
      { label: 'Destination', value: 'Target Workspace' },
      { label: 'Workspace ID', value: 'ws-frontend' },
      { label: 'Profile', value: 'developer' },
      { label: 'Trusted status', value: 'Trusted assistant (autonomous)' },
      { label: 'Initial prompt', value: 'Included below' },
    ]);
    expect(description.content).toBe(prompt);
    expect(boundApprovalDescription(description, 'sessionAdmin.create')).toEqual(description);
  });

  it('rejects malformed requests and inputs that cannot be reviewed in full before calling host', async () => {
    const { host, resolve } = makeHost();
    const policy = sessionAdminApproval(host, () => undefined);

    const invalidCalls: readonly (readonly unknown[])[] = [
      [],
      [{ name: 'One' }, { extra: true }],
      [null],
      [['not-an-object']],
      [{}],
      [{ name: '   ' }],
      [{ name: 'Bad\nName' }],
      [{ name: 'Bad\tName' }],
      [{ name: 'Double  Space' }],
      [{ name: 'x'.repeat(PO_APPROVAL_TEXT_LIMITS.value + 1) }],
      [{ name: 'Valid', workspaceId: '' }],
      [{ name: 'Valid', workspaceId: 'x'.repeat(PO_APPROVAL_TEXT_LIMITS.value + 1) }],
      [{ name: 'Valid', profile: 'bad\nprofile' }],
      [{ name: 'Valid', assistant: 'true' }],
      [{ name: 'Valid', prompt: '   ' }],
      [{ name: 'Valid', prompt: 123 }],
      [{ name: 'Valid', prompt: 'p'.repeat(PO_APPROVAL_TEXT_LIMITS.content + 1) }],
      [{ name: 'Valid', cwd: '/tmp/escape' }],
      [{ name: 'Valid', coordinator: true }],
      [{ name: 'Valid', fingerprint: 'forged' }],
    ];

    for (const args of invalidCalls) {
      await expect(policy.resolve!(args)).rejects.toThrow();
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects unreviewable host output, mismatched resolution, oversize storage, and Help deactivation', async () => {
    const overValue = 'w'.repeat(PO_APPROVAL_TEXT_LIMITS.value + 1);
    const mismatchedHost = makeHost({ assistant: true });
    await expect(
      sessionAdminApproval(mismatchedHost.host, () => undefined).resolve!([{ name: 'Dev', assistant: false }]),
    ).rejects.toThrow('trusted assistant');

    const unreviewableWorkspace = makeHost({ workspaceName: overValue });
    await expect(
      sessionAdminApproval(unreviewableWorkspace.host, () => undefined).resolve!([{ name: 'Dev' }]),
    ).rejects.toThrow('cannot be reviewed in full');

    const badFingerprint = makeHost({ fingerprint: '   ' });
    await expect(
      sessionAdminApproval(badFingerprint.host, () => undefined).resolve!([{ name: 'Dev' }]),
    ).rejects.toThrow('fingerprint');

    // Multi-byte UTF-8 prompt within UTF-16 length limit but exceeding serialized byte storage limit
    const hugeUtf8Prompt = '\u{1F600}'.repeat(32_000);
    expect(hugeUtf8Prompt.length).toBeLessThanOrEqual(PO_APPROVAL_TEXT_LIMITS.content);
    const overStorageHost = makeHost({ prompt: hugeUtf8Prompt });
    const bytes = new TextEncoder().encode(JSON.stringify([{ prompt: hugeUtf8Prompt }])).byteLength;
    if (bytes > APPROVAL_INPUT_LIMIT) {
      await expect(
        sessionAdminApproval(overStorageHost.host, () => undefined).resolve!([{ name: 'Dev', prompt: hugeUtf8Prompt }]),
      ).rejects.toThrow('too large');
    }

    let active = true;
    const { host } = makeHost();
    host.resolve = vi.fn(async (req) => {
      active = false;
      return {
        name: req.name,
        workspaceId: 'ws-1',
        workspaceName: 'Workspace',
        assistant: false,
        fingerprint: 'fp',
      };
    });
    await expect(
      sessionAdminApproval(host, () => {
        if (!active) throw new Error('Help disabled');
      }).resolve!([{ name: 'Dev' }]),
    ).rejects.toThrow('Help disabled');
  });

  it('queues durable owner-only human approval through gateApproval and blocks child/background/unavailable callers', async () => {
    const { host, resolve } = makeHost();
    const policy = sessionAdminApproval(host, () => undefined);
    const { service, submitted } = makeApprovalService();

    const pending = await gateApproval({
      service,
      policy,
      operation: { kind: 'codemode', name: 'sessionAdmin.create' },
      sessionId: 'sess-1',
      toolCallId: 'call-1',
      input: { name: 'Researcher', assistant: true, prompt: 'Check logs.' },
      arguments: [{ name: 'Researcher', assistant: true, prompt: 'Check logs.' }],
      argumentFormat: 'positional',
      caller: 'main',
      interaction: 'unattended',
    });

    expect(pending).toMatchObject({ ok: false, pending: true, approvalId: 'approval-1' });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
      requirement: 'human',
      argumentFormat: 'positional',
      description: {
        source: 'Session admin',
        title: 'Create trusted assistant session',
        ownerOnly: true,
        verifyDevice: true,
        content: 'Check logs.',
      },
      input: [
        {
          name: 'Researcher',
          workspaceId: 'ws-current',
          workspaceName: 'Current Workspace',
          assistant: true,
          prompt: 'Check logs.',
          fingerprint: 'fp-v1',
        },
      ],
    });

    resolve.mockClear();
    const refusedCalls = [
      { caller: 'child' as const, service },
      { caller: 'main' as const, background: true, service },
      { caller: 'main' as const, service: undefined },
    ];
    for (const extra of refusedCalls) {
      const result = await gateApproval({
        policy,
        operation: { kind: 'codemode', name: 'sessionAdmin.create' },
        sessionId: 'sess-1',
        toolCallId: 'call-2',
        input: { name: 'Blocked' },
        arguments: [{ name: 'Blocked' }],
        argumentFormat: 'positional',
        interaction: 'interactive',
        ...extra,
      });
      expect(result.ok).toBe(false);
      expect('pending' in result && result.pending).toBeFalsy();
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(submitted).toHaveLength(1);
  });

  it('validates reviewed payloads strictly in parseReviewed', () => {
    expect(
      parseReviewed({
        name: 'Developer',
        workspaceId: 'ws-1',
        workspaceName: 'Home',
        assistant: false,
        fingerprint: 'fp-1',
      }),
    ).toEqual({
      name: 'Developer',
      workspaceId: 'ws-1',
      workspaceName: 'Home',
      assistant: false,
      fingerprint: 'fp-1',
    });

    expect(() =>
      parseReviewed({
        name: 'Developer',
        workspaceId: 'ws-1',
        workspaceName: 'Home',
        assistant: false,
        fingerprint: 'fp-1',
        extra: 'nope',
      }),
    ).toThrow('unsupported field');

    expect(() =>
      parseReviewed({
        name: 'Developer',
        workspaceId: 'ws-1',
        workspaceName: 'Home',
        assistant: false,
      }),
    ).toThrow('fingerprint');
  });
});

describe('sessionDomainsApproval', () => {
  it('asks the host owner with the domains before and after', async () => {
    const { host } = makeHost();
    const policy = sessionDomainsApproval(host, () => undefined);
    expect(policy).toMatchObject({ requirement: 'human', ownerOnly: true, verifyDevice: true });
    const saved = await policy.resolve!([{ sessionId: 'target', domains: ['development', 'design'] }]);
    const description = await policy.describe(saved[0], { arguments: saved });
    expect(description.details).toEqual([
      { label: 'Session', value: 'Design work' },
      { label: 'Session ID', value: 'target' },
      { label: 'Workspace', value: 'Target Workspace' },
      { label: 'Domains now', value: 'development' },
      { label: 'Domains after', value: 'development, design' },
    ]);
    expect(boundApprovalDescription(description, 'sessionAdmin.setDomains')).toEqual(description);
    expect(host.setDomains).not.toHaveBeenCalled();
  });

  it('refuses malformed input and a list too long to review before asking', async () => {
    const { host } = makeHost();
    const policy = sessionDomainsApproval(host, () => undefined);
    const long = Array.from({ length: PO_APPROVAL_TEXT_LIMITS.value }, (_, index) => 'domain-' + index);
    for (const input of [
      {},
      { sessionId: 'target' },
      { sessionId: 'target', domains: ['a', 'a'] },
      { sessionId: 'target', domains: ['a'], extra: true },
      { sessionId: 'target', domains: long },
    ])
      await expect(policy.resolve!([input])).rejects.toThrow();
    expect(host.resolveDomains).not.toHaveBeenCalled();
  });
});
