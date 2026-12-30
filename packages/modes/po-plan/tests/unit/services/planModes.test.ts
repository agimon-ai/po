import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { PoConfigConflictError } from '@agimon-ai/po-config';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlanModesError } from '../../../src/dataTypes/planModesErrors';
import { createPlanModes } from '../../../src/services/planModes';
import type { PlanModesRuntime } from '../../../src/services/planModes/type';

let home: string;
let repo: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-modes-home-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-modes-repo-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

const runtime = (workspace = true, environment: Record<string, string> = {}): PlanModesRuntime => {
  const platform = createNodePlatform();
  const options = { path: platform.path, fs: platform.env(repo), homeDirectory: home, environment };
  return {
    ...options,
    hostConfig: () => createHostConfigService(options),
    workspaceConfig: () => createWorkspaceConfigService({ ...options, workspaceRoot: repo }),
    ...(workspace ? { workspaceRoot: repo } : {}),
  };
};
const hostFile = () => path.join(home, '.po', 'config.yaml');
const arch = { label: 'Architecture', brief: 'Compare two designs.\nPick one.' };

describe('planModes', () => {
  it('returns consistent scoped snapshots for concurrent cold and warm readers', async () => {
    const modes = createPlanModes(true);
    const current = runtime();
    const host = current.hostConfig()!;
    const workspace = current.workspaceConfig()!;
    const hostRead = vi.spyOn(host, 'read');
    const workspaceRead = vi.spyOn(workspace, 'read');
    const caller = { ...current, hostConfig: () => host, workspaceConfig: () => workspace };
    for (const phase of ['cold', 'warm']) {
      const start = performance.now();
      const views = await Promise.all(Array.from({ length: 16 }, () => modes.view(caller)));
      console.info(phase, performance.now() - start, hostRead.mock.calls.length, workspaceRead.mock.calls.length);
      for (const view of views) expect(view).toEqual(views[0]);
      expect(views[0]?.workspace).toBeDefined();
      expect(hostRead).toHaveBeenCalledTimes(phase === 'cold' ? 1 : 0);
      expect(workspaceRead).toHaveBeenCalledTimes(phase === 'cold' ? 1 : 0);
      hostRead.mockClear();
      workspaceRead.mockClear();
    }
  });
  it('refreshes a workspace from its own source after a host reload, without reading plugin files', async () => {
    const modes = createPlanModes(true);
    const current = runtime();
    const source = current.workspaceConfig()!;
    const read = vi.fn(async () => ({
      path: source.path,
      text: 'injected',
      settings: { projectTrust: 'ask' as const, modes: { planning: { modes: { arch } } } },
    }));
    const blocked = vi.spyOn(current.fs, 'readTextFile').mockRejectedValue(new Error('no plugin reads'));
    const host = {
      ...current.hostConfig()!,
      global: async () => '',
      read: async () => ({ path: hostFile(), text: undefined, settings: { projectTrust: 'ask' as const } }),
    };
    const workspaceConfig = vi.fn(() => ({ ...source, read }));
    const caller = { ...current, hostConfig: () => host, workspaceConfig };
    expect((await modes.view(caller)).modes[0]?.id).toBe('arch');
    workspaceConfig.mockClear();
    const hostWorkspace = vi.fn(() => undefined);
    await modes.reload({ ...runtime(false), workspaceConfig: hostWorkspace }, 'host');
    expect(workspaceConfig).not.toHaveBeenCalled();
    expect(hostWorkspace).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
    expect(blocked).not.toHaveBeenCalled();
  });
  it('saves a host mode, keeps comments, and lets a workspace override replace it until removed', async () => {
    fs.mkdirSync(path.dirname(hostFile()), { recursive: true });
    fs.writeFileSync(hostFile(), '# mine\n');
    const modes = createPlanModes(true);
    const empty = await modes.view(runtime());

    const saved = await modes.save(runtime(), {
      scope: 'host',
      id: 'arch',
      definition: arch,
      expectedHash: empty.host.hash,
    });
    const override = await modes.save(runtime(), {
      scope: 'workspace',
      id: 'arch',
      definition: { label: 'Repo arch', description: 'Ours', brief: 'Repo brief.' },
      expectedHash: saved.view.workspace!.hash,
    });
    const removed = await modes.remove(runtime(), {
      scope: 'workspace',
      id: 'arch',
      expectedHash: override.view.workspace!.hash,
    });

    expect(fs.readFileSync(hostFile(), 'utf8')).toContain('# mine');
    expect(saved.view.modes).toEqual([{ id: 'arch', ...arch, scope: 'host', overridesHost: false }]);
    expect(override.view.modes).toEqual([
      {
        id: 'arch',
        label: 'Repo arch',
        description: 'Ours',
        brief: 'Repo brief.',
        scope: 'workspace',
        overridesHost: true,
      },
    ]);
    expect(removed.view.modes).toEqual([{ id: 'arch', ...arch, scope: 'host', overridesHost: false }]);
    // The host mount sees only the host file.
    expect((await modes.view(runtime(false))).workspace).toBeUndefined();
  });

  it('keeps the newest refresh when an older read settles late', async () => {
    const modes = createPlanModes(true);
    const current = runtime(false);
    const host = current.hostConfig()!;
    const caller = { ...current, hostConfig: () => host };
    await modes.view(caller);
    const read = vi.spyOn(host, 'read');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshot = (label: string) => ({
      path: hostFile(),
      text: label,
      settings: { projectTrust: 'ask' as const, modes: { planning: { modes: { arch: { ...arch, label } } } } },
    });
    read.mockImplementationOnce(async () => {
      await gate;
      return snapshot('Older');
    });
    read.mockResolvedValueOnce(snapshot('Newer'));
    const old = modes.reload(caller, 'host');
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect((await modes.reload(caller, 'host')).modes[0]?.label).toBe('Newer');
    } finally {
      release();
      await old;
    }
    expect((await modes.view(caller)).modes[0]?.label).toBe('Newer');
  });
  it('bounds refresh work across different member scopes', async () => {
    const modes = createPlanModes(true);
    let active = 0,
      peak = 0;
    const callers = Array.from({ length: 9 }, (_, index) => {
      const current = runtime(false, { PO_SESSION_MEMBER: String(index) });
      const host = {
        ...current.hostConfig()!,
        global: async () => '',
        read: async () => {
          peak = Math.max(peak, ++active);
          await new Promise<void>((resolve) => setImmediate(resolve));
          active--;
          return { path: hostFile(), text: '', settings: { projectTrust: 'ask' as const } };
        },
      };
      return { ...current, hostConfig: () => host };
    });
    for (const caller of callers) await modes.view(caller);
    await modes.reload(callers[0]!, 'host');
    expect(peak).toBe(4);
  });
  it('refuses a write computed from a stale read', async () => {
    const modes = createPlanModes(true);
    const before = await modes.view(runtime());
    await modes.save(runtime(), { scope: 'host', id: 'arch', definition: arch, expectedHash: before.host.hash });

    const stale = modes.save(runtime(), {
      scope: 'host',
      id: 'other',
      definition: arch,
      expectedHash: before.host.hash,
    });

    await expect(stale).rejects.toBeInstanceOf(PoConfigConflictError);
  });

  it('tells every subscriber, and another session with the same files sees the change', async () => {
    const modes = createPlanModes(true);
    const first = vi.fn();
    const second = vi.fn();
    modes.subscribe(first);
    modes.subscribe(second);
    await modes.view(runtime());

    await modes.save(runtime(), { scope: 'host', id: 'arch', definition: arch, expectedHash: '' });

    expect(second).toHaveBeenCalledWith({ scope: 'host', file: hostFile() });
    expect(first).toHaveBeenCalledOnce();
    expect((await modes.view(runtime())).modes.map((mode) => mode.id)).toEqual(['arch']);
  });

  it('keeps the last good list when a hand edit breaks the file', async () => {
    const modes = createPlanModes(true);
    await modes.save(runtime(), { scope: 'host', id: 'arch', definition: arch, expectedHash: '' });
    fs.writeFileSync(
      hostFile(),
      'modes:\n  planning:\n    modes:\n      normal:\n        label: X\n        brief: Y\n',
    );

    const reloaded = await modes.reload(runtime());

    expect(reloaded.modes.map((mode) => mode.id)).toEqual(['arch']);
    expect(reloaded.error).toMatch(/built-in plan mode 'normal'/);
  });

  it('refuses reserved ids, bad definitions, and a 31st mode, but edits one at the cap', async () => {
    const modes = createPlanModes(true);
    const lines = Array.from({ length: 30 }, (_, index) => `      m${index}:\n        label: M\n        brief: B\n`);
    fs.mkdirSync(path.dirname(hostFile()), { recursive: true });
    fs.writeFileSync(hostFile(), `modes:\n  planning:\n    modes:\n${lines.join('')}`);
    const { host } = await modes.view(runtime());

    await expect(
      modes.save(runtime(), { scope: 'host', id: 'normal', definition: arch, expectedHash: host.hash }),
    ).rejects.toThrow(/built-in plan mode 'normal'/);
    await expect(
      modes.save(runtime(), {
        scope: 'host',
        id: 'm1',
        definition: { label: 'M', brief: '' },
        expectedHash: host.hash,
      }),
    ).rejects.toBeInstanceOf(PlanModesError);
    await expect(
      modes.save(runtime(), { scope: 'host', id: 'arch', definition: arch, expectedHash: host.hash }),
    ).rejects.toThrow(/at most 30/);
    const edited = await modes.save(runtime(), { scope: 'host', id: 'm0', definition: arch, expectedHash: host.hash });

    expect(edited.view.modes[0]).toMatchObject({ id: 'm0', label: 'Architecture' });
  });

  it('saves a custom debug mode now that Debug is not built in', async () => {
    const modes = createPlanModes(true);
    const { host } = await modes.view(runtime());
    const saved = await modes.save(runtime(), {
      scope: 'host',
      id: 'debug',
      definition: arch,
      expectedHash: host.hash,
    });

    expect(saved.view.modes).toEqual([expect.objectContaining({ id: 'debug', label: 'Architecture' })]);
  });

  it('caps the merged list at 30: offers the first 30, names the rest, and refuses a new id in either file', async () => {
    const modes = createPlanModes(true);
    const yaml = (prefix: string) =>
      `modes:\n  planning:\n    modes:\n${Array.from({ length: 20 }, (_, index) => `      ${prefix}${index}:\n        label: M\n        brief: B\n`).join('')}`;
    fs.mkdirSync(path.dirname(hostFile()), { recursive: true });
    fs.writeFileSync(hostFile(), yaml('h'));
    fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
    // Each file is under the per-file limit; together they hold 40.
    fs.writeFileSync(path.join(repo, '.po', 'config.yaml'), yaml('w'));

    const view = await modes.view(runtime());

    expect(view.modes).toHaveLength(30);
    expect(view.hidden).toEqual(Array.from({ length: 10 }, (_, index) => `w${index + 10}`));
    await expect(
      modes.save(runtime(), { scope: 'workspace', id: 'new', definition: arch, expectedHash: view.workspace!.hash }),
    ).rejects.toThrow(/at most 30/);
    // A hidden mode is still known, so it can be edited or removed to get back under the cap.
    await expect(
      modes.remove(runtime(), { scope: 'workspace', id: 'w19', expectedHash: view.workspace!.hash }),
    ).resolves.toMatchObject({ view: { hidden: expect.not.arrayContaining(['w19']) } });
  });

  it("merges the person's Global settings beneath the host and workspace files, and rereads a refreshed copy", async () => {
    const binding = { issuer: 'https://issuer.test', org: 'org-1', subject: 'member-1' };
    const member = runtime(true, { PO_SESSION_MEMBER: JSON.stringify(binding) });
    const grant = (modes: Record<string, { label: string; brief: string }>) =>
      fs.writeFileSync(
        path.join(home, '.po', 'global-settings.yaml'),
        JSON.stringify({ members: [{ binding, yaml: JSON.stringify({ modes: { planning: { modes } } }) }] }),
      );
    fs.mkdirSync(path.dirname(hostFile()), { recursive: true });
    fs.writeFileSync(
      hostFile(),
      'modes:\n  planning:\n    modes:\n      shared:\n        label: Host\n        brief: B\n',
    );
    fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.po', 'config.yaml'),
      'modes:\n  planning:\n    modes:\n      wide:\n        label: Repo\n        brief: B\n',
    );
    grant({ wide: { label: 'Global wide', brief: 'G' }, shared: { label: 'Global shared', brief: 'G' }, mine: arch });
    const modes = createPlanModes(true);

    const first = await modes.view(member);
    grant({ mine: arch, later: { label: 'Later', brief: 'L' } });
    const refreshed = await modes.view(member);

    expect(first.modes.map(({ id, label, scope, overridesHost }) => ({ id, label, scope, overridesHost }))).toEqual([
      { id: 'wide', label: 'Repo', scope: 'workspace', overridesHost: true },
      { id: 'shared', label: 'Host', scope: 'host', overridesHost: false },
      { id: 'mine', label: 'Architecture', scope: 'global', overridesHost: false },
    ]);
    expect(refreshed.modes.map((mode) => `${mode.scope}:${mode.id}`)).toEqual([
      'global:mine',
      'global:later',
      'host:shared',
      'workspace:wide',
    ]);
    // Another person's settings, and a host with no grant, never apply.
    expect((await modes.view(runtime())).modes.map((mode) => mode.id)).toEqual(['shared', 'wide']);
  });
});
