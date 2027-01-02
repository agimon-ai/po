import { expect, it, vi } from 'vitest';

import { PO_CODEMODE_CATALOG_CONTRACT } from '../../../../../src/schemas/codemode';
import type { ChildCodeBinding } from '../../../../../src/systems/child/adapters/headlessChildTools';
import { forkReadonlyTools } from '../../../../../src/systems/main/adapters/headlessForkTools';

function fixture(liveObjects = false) {
  const read = { effect: 'read', forkReadonly: true };
  const entries = [
    {
      name: 'newPlugin',
      portable: true,
      approval: { ask: {} },
      access: {
        childScope: 'session-only',
        members: {
          inspect: read,
          extra: { ...read, forkReadonly: 'steering' },
          main: { ...read, caller: 'main' },
          ask: read,
          child: { caller: 'any', effect: 'read' },
          write: { ...read, effect: 'write' },
          session: { ...read, effect: 'session' },
          inactive: read,
        },
      },
    },
    {
      name: 'files',
      source: '@agimon-ai/po-codemode',
      portable: true,
      childTools: ['read', 'ls'],
      access: { childScope: 'honors-run-child', members: { read, ls: read, find: read } },
    },
  ];
  const denied = new Set(['inactive']);
  let binding: ChildCodeBinding | undefined;
  const execute = vi.fn();
  const shared = {
    options: { cwd: '/work', environment: {} },
    appliedChildTools: [],
    headlessReady: true,
    toolSurfaceReady: true,
    mcpServiceRoot: {
      resolve: (key: unknown) =>
        key === PO_CODEMODE_CATALOG_CONTRACT
          ? {
              boundedAvailable: () => !liveObjects,
              list: () => entries,
              isActive: (_entry: unknown, name: string) => !denied.has(name),
            }
          : (() => {
              throw new Error('Fork resolved an execution provider');
            })(),
    },
    headlessHost: {
      status: { ready: true },
      ownsCodeTool: () => true,
      allowsToolCapability: (name: string) => !denied.has(name),
      allowsEffect: (effect: string) => !denied.has(effect),
    },
    bindChildTools: (_names: string[], grant: ChildCodeBinding) => {
      binding = grant;
      return ['read', 'grep', 'ls', 'find', 'exec', 'discover', 'bash', 'write', 'edit', 'ask', 'mcp', 'send'].map(
        (name) => ({
          name,
          effect: name === 'grep' ? undefined : 'read',
          get execute() {
            return execute;
          },
          get executionDependencies() {
            throw new Error('Fork enumerated execution dependencies');
          },
        }),
      );
    },
  };
  const request = { files: ['read', 'grep', 'ls'], tasks: ['get'] };
  const tools = forkReadonlyTools(shared as unknown as Parameters<typeof forkReadonlyTools>[0], request);
  request.tasks.push('assign');
  function discover(tier: 'standard' | 'steering', list?: Record<string, string[]>) {
    const discovered = forkReadonlyTools(shared as unknown as Parameters<typeof forkReadonlyTools>[0], list, tier);
    return { binding: binding!, tools: discovered };
  }
  return { shared, tools, binding, execute, entries, denied, discover };
}

it('pins member grants and revokes both the carrier and captured methods with the parent', async () => {
  const { shared, tools, binding, execute } = fixture();
  expect(tools.map((t) => t.name)).toEqual(['read', 'ls', 'exec', 'discover']);
  expect(binding?.forkReadonly).toBe(true);
  const allowed = binding!.childAllowsMember!;
  expect(allowed('tasks.get')).toBe(true);
  for (const name of ['tasks.assign', 'tasks.get.extra', 'network.send', 'constructor.name'])
    expect(allowed(name)).toBe(false);
  shared.toolSurfaceReady = false;
  expect(allowed('tasks.get')).toBe(false);
  for (const tool of tools) await expect(Reflect.apply(tool.execute, tool, ['id', {}])).rejects.toThrow('revoked');
  expect(execute).not.toHaveBeenCalled();
});

it('never borrows live-object carriers', () => {
  expect(fixture(true).tools.map((t) => t.name)).toEqual(['read', 'ls']);
});

it('discovers exact audited reads and enforces both the tier and explicit narrowing', () => {
  const { discover } = fixture();
  const { binding, tools } = discover('standard');
  expect(binding.allowedMembers).toEqual({ newPlugin: ['inspect'], files: ['read', 'ls'] });
  expect(tools.map((tool) => tool.name)).toEqual(['read', 'ls', 'exec', 'discover']);
  expect(discover('steering').binding.allowedMembers?.newPlugin).toEqual(['inspect', 'extra']);
  expect(discover('steering', { newPlugin: ['extra', 'write', 'child'] }).binding.allowedMembers).toEqual({
    newPlugin: ['extra'],
  });
  expect(discover('standard', {}).binding.allowedMembers).toEqual({});
});

it('rechecks member, effect, carrier, native and registration grants without adding new ones', () => {
  const { discover, entries, denied } = fixture();
  const { binding } = discover('standard');
  const allows = binding.childAllowsMember!;
  expect(allows('newPlugin.inspect')).toBe(true);
  denied.delete('inactive');
  expect(allows('newPlugin.inactive')).toBe(false);
  for (const name of ['inspect', 'read', 'exec']) {
    denied.add(name);
    expect(allows('newPlugin.inspect')).toBe(false);
    denied.delete(name);
  }
  denied.add('ls');
  expect(binding.childAllows?.('ls')).toBe(false);
  entries[0] = { ...entries[0]! };
  expect(allows('newPlugin.inspect')).toBe(false);
});

it('intersects explicit requests with live grants even after a wider discovery', async () => {
  const { discover, denied, execute } = fixture();
  const { tools, binding } = discover('steering');
  expect(binding.childAllowsMember!('newPlugin.inspect')).toBe(true);
  denied.add('inspect');
  denied.add('ls');
  expect(binding.childAllowsMember!('newPlugin.inspect')).toBe(false);
  const stale = tools.find((tool) => tool.name === 'ls')!;
  await expect(Reflect.apply(stale.execute, stale, ['id', {}])).rejects.toThrow('revoked');
  expect(execute).not.toHaveBeenCalled();
  const narrowed = discover('standard', {
    newPlugin: ['inspect', 'extra', 'ask', 'main', 'write', 'session'],
    files: ['read', 'ls', 'write'],
    shell: ['bash'],
  });
  expect(narrowed.binding.allowedMembers).toEqual({ files: ['read'] });
  expect(narrowed.tools.map((tool) => tool.name)).toEqual(['read', 'exec', 'discover']);
});
