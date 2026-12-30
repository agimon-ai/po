import fs from 'node:fs';
import os from 'node:os';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessSelection, PoHeadlessSelectionChange } from '@agimon-ai/po-core/headless';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Context, Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import resource from '../../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-plugins.server';
import { createPluginNamespace } from '../../src/services/pluginNamespace';

const path = createNodePlatform().path;

const DOMAINS_FILE = '.po/domains.yaml';
const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function write(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

type Bound = {
  search(input?: unknown): Promise<{ name: string; active: boolean }[]>;
  enable(input: unknown): Promise<{ name: string; active: boolean }>;
  disable(input: unknown): Promise<{ name: string; active: boolean }>;
};

function setup(selected: string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-plugin-namespace-')));
  temporaries.push(root);
  write(root, '.po/tools/design/skills/figma/SKILL.md', '---\nname: figma-handoff\ndescription: x\n---\nBody');
  write(root, '.po/tools/design/.mcp.json', '{"mcpServers":{"figma":{"command":"npx"}}}');
  write(root, '.po/tools/notes/skills/summary/SKILL.md', '---\nname: summarize\ndescription: x\n---\nBody');
  write(
    root,
    DOMAINS_FILE,
    [
      'plugins:',
      '  standalone: [notes]',
      '  disabled: [off]',
      '  entries:',
      '    design: tools/design',
      '    notes: tools/notes',
      '    off: tools/off',
      'domains:',
      '  design: { plugins: [design, off] }',
      '  work: { plugins: [] }',
      '',
    ].join('\n'),
  );
  let selection: PoHeadlessSelection = { preset: 'development', activeLayers: [], domains: selected };
  const changeSelection = vi.fn(async (change: PoHeadlessSelectionChange) => {
    if (change.axis === 'state')
      selection = { ...selection, state: { ...selection.state, [change.key]: change.values } };
  });
  const namespace = createPluginNamespace({
    sessionId: 's1',
    host: {
      path,
      readOrigin: async () => 'https://market.example',
      fs: createNodePlatform().env(root),
      homeDirectory: root,
    },
    agent: {
      get context() {
        return { selection } as never;
      },
      changeSelection,
    },
  });
  const disposers: (() => void)[] = [];
  const controller = new AbortController();
  const bind = (sessionId = 's1', caller: 'main' | 'child' = 'main') =>
    namespace.bind({
      sessionId,
      caller,
      signal: controller.signal,
      onDispose: (cleanup) => void disposers.push(cleanup as () => void),
    } as PoCodemodeRun) as Bound;
  return {
    root,
    namespace,
    bind,
    controller,
    changeSelection,
    selection: () => selection,
    dispose: () => disposers.forEach((cleanup) => cleanup()),
  };
}

describe('plugins namespace', () => {
  it('reports what each plugin brings and whether it loads in this session', async () => {
    const { root, bind, namespace } = setup(['work']);
    const before = fs.readFileSync(path.join(root, DOMAINS_FILE), 'utf8');
    const found = await bind().search();
    assertCodemodeContract({
      namespace,
      run: { sessionId: 's1', signal: new AbortController().signal, onDispose: () => undefined },
      fixtures: [{ member: 'search', result: found }],
      examples: `(await plugins.enable({name:'design'})).active;
// @ts-expect-error name is required
plugins.disable({});`,
    });
    expect(found).toEqual([
      {
        name: 'design',
        skills: ['figma-handoff'],
        mcpServers: ['figma'],
        hooks: 0,
        domains: ['design'],
        enabled: true,
        active: false,
        approvable: true,
      },
      {
        name: 'notes',
        skills: ['summarize'],
        mcpServers: [],
        hooks: 0,
        domains: [],
        enabled: true,
        active: true,
        approvable: true,
      },
      expect.objectContaining({
        name: 'off',
        domains: ['design'],
        enabled: false,
        active: false,
        missing: true,
        approvable: false,
        unavailableReason: expect.stringContaining('not installed'),
      }),
    ]);
    // Search reads only.
    expect(fs.readFileSync(path.join(root, DOMAINS_FILE), 'utf8')).toBe(before);
  });

  it('matches skill names and follows the live selection', async () => {
    const { bind } = setup(['design']);
    await expect(bind().search({ query: 'FIGMA' })).resolves.toEqual([
      expect.objectContaining({ name: 'design', active: true }),
    ]);
  });

  it('rejects bad input, another session, cancellation and a disposed run', async () => {
    const { bind, controller, dispose } = setup([]);
    await expect(bind().search({ query: 1 })).rejects.toThrow('query');
    expect(() => bind('s2')).toThrow('another session');
    const bound = bind();
    dispose();
    await expect(bound.search()).rejects.toThrow('disposed');
    controller.abort();
    await expect(bind().search()).rejects.toThrow();
  });

  it('asks the person before turning on a plugin outside the selected domains, pinning what they see', async () => {
    const { namespace } = setup(['work']);
    const approval = namespace.approval!.enable!;
    expect(approval.requirement).toBe('human');
    await expect(approval.applies!({ name: 'design' })).resolves.toBe(true);
    // Standalone and already active: nothing to approve.
    await expect(approval.applies!({ name: 'notes' })).resolves.toBe(false);
    await expect(approval.resolve!([{ name: 'design', version: 'ignored' }])).resolves.toEqual([{ name: 'design' }]);
    const described = await approval.describe({ name: 'design' });
    expect(described.details).toEqual(
      expect.arrayContaining([
        { label: 'Skills', value: 'figma-handoff' },
        { label: 'MCP servers', value: 'figma' },
      ]),
    );
    // The person turned it off, or no domain lists it: refused before anyone is asked.
    // Not installed: refused before a card is created.
    await expect(approval.resolve!([{ name: 'off' }])).rejects.toThrow('not installed');
    await expect(approval.describe({ name: 'off' })).rejects.toThrow('not installed');
    await expect(approval.resolve!([{ name: 'missing' }])).rejects.toThrow('No plugin named');
  });

  it('turns a plugin on for this session only, and off again', async () => {
    const { root, bind, changeSelection, selection } = setup(['work']);
    const before = fs.readFileSync(path.join(root, DOMAINS_FILE), 'utf8');
    await expect(bind().enable({ name: 'design' })).resolves.toEqual({ name: 'design', active: true });
    expect(selection().state).toEqual({ plugins: ['design'] });
    expect(selection().domains).toEqual(['work']);
    await expect(bind().search({ query: 'figma' })).resolves.toEqual([
      expect.objectContaining({ name: 'design', active: true }),
    ]);
    // Enabling again changes nothing.
    await bind().enable({ name: 'design' });
    expect(changeSelection).toHaveBeenCalledTimes(1);
    await expect(bind().disable({ name: 'design' })).resolves.toEqual({ name: 'design', active: false });
    expect(selection().state).toEqual({ plugins: [] });
    expect(fs.readFileSync(path.join(root, DOMAINS_FILE), 'utf8')).toBe(before);
  });

  it('refuses a subagent, a changed version and a disabled plugin', async () => {
    const { bind, changeSelection } = setup(['work']);
    await expect(bind('s1', 'child').enable({ name: 'design' })).rejects.toThrow('main agent');
    await expect(bind().enable({ name: 'design', version: '0.9.0' })).rejects.toThrow('changed since');
    await expect(bind().enable({ name: 'off' })).rejects.toThrow('not installed');
    expect(changeSelection).not.toHaveBeenCalled();
  });
  it('ships a pinned, ungated guide linked from llms.txt', async () => {
    const guide = await Effect.runPromise(
      buildContribution(resource, Context.make(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource)),
    );
    expect(guide).toMatchObject({ name: 'codemode-how-to-plugins', pinned: true, kind: 'skill' });
    expect(guide).not.toHaveProperty('when');
    const index = fs.readFileSync(new URL('../../llms.txt', import.meta.url), 'utf8');
    expect(index).toContain('./src/prompts/codemode-how-to-plugins/SKILL.md');
  });
});
