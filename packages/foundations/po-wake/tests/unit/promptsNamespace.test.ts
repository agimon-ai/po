import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import type { ModelPromptDefinition } from '@agimon-ai/po-core/modelPrompts';
import { ModelPromptConflictError } from '@agimon-ai/po-core/modelPrompts';
import { describe, expect, it, vi } from 'vitest';

import {
  createPromptAdminNamespace,
  createPromptsNamespace,
  PROMPT_GATE_WARNING,
  registerPrompts,
} from '../../src/services/promptsNamespace';

const LOCKED = 'Locked contract.';
const gate: ModelPromptDefinition<{ n: number }> = {
  id: 'test.gate',
  version: 2,
  description: 'Gate prompt.',
  variables: ['n'],
  sample: { n: 1 },
  defaultTemplate: 'Check {{ n }}.',
  locked: () => LOCKED,
  gate: 'review',
};

function setup(options: { help?: boolean; writable?: boolean; conflict?: boolean } = {}) {
  const writes: unknown[] = [];
  const layers = {
    read: async () => ({
      host: { path: 'h', hash: 'H1', overrides: {} },
      workspace: { path: 'w', hash: 'W1', overrides: {} },
    }),
    write: async (...args: unknown[]) => {
      if (options.conflict) throw new ModelPromptConflictError();
      writes.push(args);
    },
  };
  const service = createModelPromptService({ layers: layers as never, writable: options.writable ?? true });
  service.register([gate]);
  const audit = { recordCommitted: vi.fn(async () => undefined), history: vi.fn() };
  const agent = {
    assertActive: () => undefined,
    context: { selection: { state: { mode: options.help === false ? [] : ['help'] } } },
  };
  const namespaceOptions = {
    sessionId: 's',
    agent: agent as never,
    service: () => service,
    audit: () => audit as never,
  };
  return { service, writes, audit, namespaceOptions };
}

const bind = (namespace: ReturnType<typeof createPromptAdminNamespace>, extra: Record<string, unknown> = {}) =>
  namespace.bind({
    sessionId: 's',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose() {},
    ...extra,
  } as never) as Record<string, (input: unknown) => Promise<unknown>>;

describe('prompts namespace', () => {
  it('lists and reads detached prompt views in any session', async () => {
    const { namespaceOptions } = setup({ help: false });
    const api = createPromptsNamespace(namespaceOptions).bind({
      sessionId: 'other',
      caller: 'subagent',
      signal: new AbortController().signal,
      onDispose() {},
    } as never) as Record<string, (input?: unknown) => Promise<any>>;
    expect((await api.list!()).map((entry: { id: string }) => entry.id)).toEqual(['test.gate']);
    const view = await api.read!('test.gate');
    expect(view.effective.text).toBe('Check 1.\n\n' + LOCKED);
    expect(await api.validate!({ id: 'test.gate', template: '{% include "x" %}' })).toMatchObject({ ok: false });
  });

  it('gives a clear error when the service is missing', async () => {
    const api = createPromptsNamespace({ sessionId: 's', agent: {} as never, service: () => undefined }).bind({
      signal: new AbortController().signal,
    } as never) as Record<string, () => Promise<unknown>>;
    await expect(api.list!()).rejects.toThrow(/not available/u);
  });
});

describe('promptAdmin', () => {
  it('is Help only, main agent only, needs approval and is owner-only', async () => {
    const { namespaceOptions } = setup();
    const namespace = createPromptAdminNamespace(namespaceOptions);
    expect(namespace.when).toBeDefined();
    expect(namespace.approval?.set).toMatchObject({ requirement: 'human', ownerOnly: true });
    const input = { scope: 'host', id: 'test.gate', expectedHash: 'H1', value: { mode: 'append', template: 'More.' } };
    await expect(bind(namespace, { caller: 'subagent' }).set!(input)).rejects.toThrow(/main agent/u);
    await expect(bind(namespace).set!(input)).rejects.toThrow(/after the person approves/u);
    const outside = setup({ help: false });
    await expect(
      bind(createPromptAdminNamespace(outside.namespaceOptions), { approvedCall: true }).set!(input),
    ).rejects.toThrow(/Help mode/u);
  });

  it('validates before the card, shows the gate warning and the locked part', async () => {
    const { namespaceOptions } = setup();
    const policy = createPromptAdminNamespace(namespaceOptions).approval!.set!;
    await expect(
      policy.resolve!([{ scope: 'host', id: 'test.gate', value: { mode: 'append', template: '{{ secret }}' } }]),
    ).rejects.toThrow(/Unknown variables/u);
    await expect(policy.resolve!([{ scope: 'host', id: 'nope.x', value: null }])).rejects.toThrow(/Unknown prompt id/u);
    const [write] = await policy.resolve!([
      { scope: 'workspace', id: 'test.gate', value: { mode: 'append', template: 'Be strict.' } },
    ]);
    expect(write).toMatchObject({ expectedHash: 'W1', gate: 'review' });
    const card = await policy.describe!(write, { arguments: [write] } as never);
    expect(card.summary).toContain(PROMPT_GATE_WARNING);
    expect(card.content).toContain('Be strict.');
    expect(card.content).toContain('--- Locked by Po (always last) ---\n' + LOCKED);
  });

  it('writes the reviewed change with its hash and records an audit entry', async () => {
    const { namespaceOptions, writes, audit } = setup();
    const namespace = createPromptAdminNamespace(namespaceOptions);
    const [write] = await namespace.approval!.set!.resolve!([
      { scope: 'host', id: 'test.gate', value: { mode: 'replace', template: 'Only.' } },
    ]);
    await bind(namespace, { approvedCall: true }).set!(write);
    expect(writes).toEqual([['host', 'test.gate', { mode: 'replace', template: 'Only.', baseVersion: 2 }, 'H1']]);
    expect(audit.recordCommitted).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update',
        producer: 'po-wake/promptAdmin',
        resource: { kind: 'prompt-override', id: 'test.gate', scope: 'host' },
      }),
    );
  });

  it('refuses a stale write', async () => {
    const { namespaceOptions } = setup({ conflict: true });
    const namespace = createPromptAdminNamespace(namespaceOptions);
    const [write] = await namespace.approval!.set!.resolve!([
      { scope: 'host', id: 'test.gate', value: { mode: 'append', template: 'x' } },
    ]);
    await expect(bind(namespace, { approvedCall: true }).set!(write)).rejects.toThrow(
      'Read again and propose again. Nothing ran.',
    );
  });

  it('is not offered when the host cannot write', () => {
    const { namespaceOptions } = setup({ writable: false });
    const names: string[] = [];
    registerPrompts(namespaceOptions, (namespace) => (names.push(namespace.name), { dispose() {} }));
    expect(names).toEqual(['prompts']);
  });
});
