import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bindPlanAdmin, createPlanAdminNamespace } from '../../../src/services/planAdminNamespace';
import { createPlanModes } from '../../../src/services/planModes';
import type { PlanModesRuntime } from '../../../src/services/planModes/type';

let home: string;
let repo: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-admin-home-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-admin-repo-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

interface Members {
  list(): Promise<{ modes: { id: string; label: string }[] }>;
  save(input: unknown): Promise<{ view: { modes: { id: string }[] }; active: boolean }>;
  remove(input: unknown): Promise<unknown>;
}

function setup() {
  const platform = createNodePlatform();
  const options = {
    path: platform.path,
    fs: platform.env(repo),
    homeDirectory: home,
    environment: {},
    workspaceRoot: repo,
  };
  const runtime: PlanModesRuntime = {
    path: options.path,
    hostConfig: () => createHostConfigService(options),
    workspaceConfig: () => createWorkspaceConfigService(options),
    fs: options.fs,
    homeDirectory: home,
    environment: {},
    workspaceRoot: repo,
  };
  const modes = createPlanModes(true);
  let available = true;
  const namespace = createPlanAdminNamespace({
    sessionId: 's1',
    service: () => modes,
    runtime,
    assertAvailable: () => {
      if (!available) throw new Error('planAdmin needs the current Help mode session.');
    },
  });
  const save = namespace.approval!.save!;
  const bind = (run: Partial<PoCodemodeRun> = {}) =>
    namespace.bind({
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose: () => {},
      caller: 'main',
      ...run,
    } as PoCodemodeRun) as unknown as Members;
  return { namespace, save, bind, endHelp: () => (available = false) };
}

const input = { scope: 'host', id: 'arch', label: 'Architecture', brief: 'Compare two designs.' };
const approved = { approvedCall: { approvalId: 'a1' } };

describe('planAdmin', () => {
  it('writes exactly what the owner reviewed, after approval', async () => {
    const { save, bind } = setup();

    const [pinned] = await save.resolve!([input]);
    const shown = await save.describe(input, { arguments: [pinned] });
    const result = await bind(approved).save(pinned);

    expect(shown).toMatchObject({
      source: 'Plan modes',
      title: 'Add plan mode: arch',
      content: 'Brief\n\nCompare two designs.',
    });
    expect(save).toMatchObject({ requirement: 'human', ownerOnly: true });
    expect(result.view.modes.map((mode) => mode.id)).toEqual(['arch']);
    expect(fs.readFileSync(path.join(home, '.po', 'config.yaml'), 'utf8')).toContain('Compare two designs.');
    expect((await bind().list()).modes).toMatchObject([{ id: 'arch', label: 'Architecture' }]);
  });

  it('refuses writes that are unapproved, from a subagent or unknown caller, or unattended', async () => {
    const { save, bind } = setup();
    const [pinned] = await save.resolve!([input]);

    await expect(bind().save(pinned)).rejects.toThrow("owner's approval");
    await expect(bind({ ...approved, caller: 'child' }).save(pinned)).rejects.toThrow('main agent');
    await expect(bind({ ...approved, caller: undefined }).save(pinned)).rejects.toThrow('main agent');
    await expect(bind({ ...approved, background: true }).save(pinned)).rejects.toThrow('foreground');
    await expect(bind({ ...approved, interaction: 'unattended' }).save(pinned)).rejects.toThrow('foreground');
    expect(() => save.applies?.(input, { arguments: [input], delegated: true })).toThrow('main agent');
    expect(fs.existsSync(path.join(home, '.po', 'config.yaml'))).toBe(false);
  });

  it('refuses another session, and every call once Help is off', async () => {
    const { namespace, save, bind, endHelp } = setup();
    const members = bind();
    expect(() =>
      namespace.bind({
        sessionId: 'other',
        signal: new AbortController().signal,
        onDispose: () => {},
      } as PoCodemodeRun),
    ).toThrow('another session');

    endHelp();

    await expect(members.list()).rejects.toThrow('Help mode');
    await expect(save.resolve!([input])).rejects.toThrow('Help mode');
  });

  it('refuses an approval whose file changed after review', async () => {
    const { save, bind } = setup();
    const [pinned] = await save.resolve!([input]);
    fs.mkdirSync(path.join(home, '.po'), { recursive: true });
    fs.writeFileSync(path.join(home, '.po', 'config.yaml'), '# edited by hand\n');

    await expect(bind(approved).save(pinned)).rejects.toThrow('changed after the owner approved');
    expect(fs.readFileSync(path.join(home, '.po', 'config.yaml'), 'utf8')).toBe('# edited by hand\n');
  });

  it('refuses a bad definition before the owner is asked', async () => {
    const { save } = setup();
    await expect(save.resolve!([{ ...input, id: 'normal' }])).rejects.toThrow("built-in plan mode 'normal'");
    await expect(save.resolve!([{ ...input, scope: 'elsewhere' }])).rejects.toThrow('host or workspace');
  });
});

describe('bindPlanAdmin', () => {
  it('registers once with a declarative Help condition and withdraws it when code mode goes away', async () => {
    const namespaces: PoCodemodeNamespace[] = [];
    const disposals: ReturnType<typeof vi.fn>[] = [];
    let listener: (() => void) | undefined;
    const selection = { state: { mode: [] as string[] } };
    const host = {
      context: { sessionId: 's1', selection },
      assertActive: vi.fn(),
      subscribeSelection: (next: () => void) => {
        listener = next;
        return () => undefined;
      },
    } as unknown as PoHeadlessHostService;
    const codemode = {
      register: (_source: string, namespace: PoCodemodeNamespace) => {
        namespaces.push(namespace);
        const dispose = vi.fn();
        disposals.push(dispose);
        return { dispose };
      },
    };
    const scope = await PoServerScope.open('session');
    const release = await scope.bind(PO_CODEMODE_CONTRACT, codemode as never);
    const stop = bindPlanAdmin(host, { service: () => createPlanModes(false), runtime: {} as PlanModesRuntime })(scope);

    expect(namespaces.map((namespace) => namespace.name)).toEqual(['planAdmin']);
    expect(namespaces[0]).toMatchObject({ when: { state: { mode: 'help' } }, access: { caller: 'main' } });
    expect(listener).toBeUndefined();
    selection.state.mode = ['help'];
    selection.state.mode = [];
    selection.state.mode = ['help'];
    expect(namespaces).toHaveLength(1);
    expect(disposals[0]).not.toHaveBeenCalled();

    // Code mode going away withdraws the namespace it registered.
    await release();
    expect(disposals[0]).toHaveBeenCalledOnce();
    stop();
    await scope.dispose();
  });
});
