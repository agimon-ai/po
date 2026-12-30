import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import { PO_SPACE_CONTRACT, type PoSpaceService } from '@agimon-ai/po-core/platform';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import {
  DI_TX_PARTICIPANT_SYMBOL,
  type DiCellFactory,
  type DiTransactionParticipant,
  type PreparedCellSwap,
} from '@agimon-ai/po-core/serverTransaction';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { createSpaceService, spaceUsersRoot } from '../../src/services/space';

const testPath = createNodePlatform().path;

const signal = new AbortController().signal;
const caller = {};
const service = (root: string, usersRoot = '/home/po-space/users') =>
  createSpaceService(
    { path: testPath, personal: { root }, usersRoot },
    createNodePlatform({ homeDirectory: home }).env(home),
  );
let home: string;
const cleanup: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-space-'));
});

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  rmSync(home, { recursive: true, force: true });
});

async function served(level: PoApiScope, parent?: PoServerScope, environment: Record<string, string> = {}) {
  const host = createPoServerHost({
    scope: level,
    context: {
      scope: level,
      cwd: home,
      workspaceId: 'ws',
      sessionId: 'session-1',
      onNotice: vi.fn(),
      environment: { PO_HOME: path.join(home, '.po'), ...environment },
      homeDirectory: home,
    },
  });
  const scope = await PoServerScope.open(level, parent);
  await scope.serve({ host, platform: createNodePlatform({ homeDirectory: home }) });
  cleanup.push(() => host.dispose());
  if (parent === undefined) cleanup.push(() => scope.dispose());
  return scope;
}

describe('space service', () => {
  it('always offers Personal and lists a provider only for callers it resolves', async () => {
    const space = service('/home/po-host-artifacts');
    expect(await space.spaces(caller, signal)).toEqual([
      {
        id: 'personal',
        label: 'Personal',
        kind: 'personal',
        capabilities: {
          renameSpace: false,
          deleteSpace: false,
          writeFiles: true,
          deleteFiles: true,
          moveIn: true,
          moveOut: true,
        },
      },
    ]);
    const member = { principal: { issuer: 'https://id', subject: 'ann' } };
    const unregister = space.registerProvider({
      id: 'shared',
      label: 'Shared',
      resolve: async (who) => (who.principal?.subject === 'ann' ? { root: '/srv/shared', key: 'org:1' } : undefined),
    });
    expect((await space.spaces(member, signal)).map((entry) => entry.id)).toEqual(['personal', 'shared']);
    expect((await space.spaces(caller, signal)).map((entry) => entry.id)).toEqual(['personal']);
    expect(await space.resolve(member, 'shared', signal)).toEqual({ root: '/srv/shared', key: 'org:1' });
    expect(await space.resolve(caller, 'shared', signal)).toBeUndefined();
    unregister();
    expect(await space.resolve(member, 'shared', signal)).toBeUndefined();
  });

  it('refuses reserved, malformed and duplicate ids, and relative provider folders', async () => {
    const space = service('/home/po-host-artifacts');
    const resolve = async () => ({ root: 'relative/folder' });
    expect(() => space.registerProvider({ id: 'personal', label: 'x', resolve })).toThrow(/reserved/u);
    expect(() => space.registerProvider({ id: 'Bad Id', label: 'x', resolve })).toThrow(/malformed/u);
    space.registerProvider({ id: 'team', label: 'Team', resolve });
    expect(() => space.registerProvider({ id: 'team', label: 'Team', resolve })).toThrow(/already/u);
    await expect(space.resolve(caller, 'team', signal)).rejects.toThrow(/absolute/u);
    // A failing provider never hides Personal.
    expect((await space.spaces(caller, signal)).map((s) => ({ id: s.id, label: s.label }))).toEqual([
      { id: 'personal', label: 'Personal' },
    ]);
  });

  it('moves a file into a space it resolves, refuses unknown spaces alike, and never moves once cancelled', async () => {
    const personal = path.join(home, 'personal');
    const session = path.join(home, 'session');
    mkdirSync(session, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(session, 'report.md'), 'ready');
    const space = service(personal);
    const source = { root: session, path: 'report.md' };
    await expect(space.moveIn(caller, 'team', source, signal)).rejects.toMatchObject({ status: 404 });
    const cancelled = new AbortController();
    cancelled.abort(new Error('Stopped'));
    await expect(space.moveIn(caller, 'personal', source, cancelled.signal)).rejects.toThrow('Stopped');
    expect(existsSync(path.join(session, 'report.md'))).toBe(true);
    expect(await space.moveIn(caller, 'personal', source, signal)).toEqual({
      path: 'report.md',
      reference: '@space:personal/report.md',
    });
    expect(readFileSync(path.join(personal, 'report.md'), 'utf8')).toBe('ready');
    expect(existsSync(path.join(session, 'report.md'))).toBe(false);
  });

  it('gives each person their own Personal, the same in every org, and the owner the host shelf', async () => {
    const space = service('/home/po-host-artifacts');
    const ann = { principal: { issuer: 'https://id', subject: 'ann' } };
    const bob = { principal: { issuer: 'https://id', subject: 'bob' } };
    const annRoot = (await space.resolve(ann, 'personal', signal))!.root;
    expect(annRoot).toMatch(/^\/home\/po-space\/users\/[0-9a-f]{64}$/u);
    expect(annRoot).not.toContain('ann');
    expect((await space.resolve(bob, 'personal', signal))!.root).not.toBe(annRoot);
    expect((await space.resolve({ ...ann, org: 'other' }, 'personal', signal))!.root).toBe(annRoot);
    // The same subject at another issuer is another person.
    const elsewhere = { principal: { issuer: 'https://other', subject: 'ann' } };
    expect((await space.resolve(elsewhere, 'personal', signal))!.root).not.toBe(annRoot);
    expect(await space.resolve(caller, 'personal', signal)).toEqual({ root: '/home/po-host-artifacts' });

    let claimed: { issuer: string; subject: string } | undefined;
    const undo = space.setOwner(() => claimed);
    // An unclaimed hub has no owner yet, so ann is still a guest.
    expect((await space.resolve(ann, 'personal', signal))!.root).toBe(annRoot);
    claimed = ann.principal;
    expect(await space.resolve(ann, 'personal', signal)).toEqual({ root: '/home/po-host-artifacts' });
    expect((await space.resolve(bob, 'personal', signal))!.root).toMatch(/^\/home\/po-space\/users\//u);
    undo();
    expect((await space.resolve(ann, 'personal', signal))!.root).toBe(annRoot);
  });

  it('moves into the mover’s own Personal, never another person’s', async () => {
    const session = path.join(home, 'session');
    mkdirSync(session, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(session, 'report.md'), 'ann');
    const space = service(path.join(home, 'shelf'), path.join(home, 'users'));
    const ann = { principal: { issuer: 'https://id', subject: 'ann' } };
    await space.moveIn(ann, 'personal', { root: session, path: 'report.md' }, signal);
    const annRoot = (await space.resolve(ann, 'personal', signal))!.root;
    expect(readFileSync(path.join(annRoot, 'report.md'), 'utf8')).toBe('ann');
    expect(existsSync(path.join(home, 'shelf', 'report.md'))).toBe(false);
  });
});

describe('po-space root', () => {
  it('binds po/space at host level with Personal on the existing host shelf, inherited by sessions', async () => {
    const host = await served('host');
    await host.install([serverPlugin]);
    const session = await served('session', await served('workspace', host));
    const space = session.resolve(PO_SPACE_CONTRACT) as PoSpaceService;
    expect(await space.resolve(caller, 'personal', signal)).toEqual({
      root: path.join(home, '.po', 'agent', 'po-host-artifacts'),
    });
    const other = await space.resolve({ principal: { issuer: 'https://id', subject: 'ann' } }, 'personal', signal);
    expect(path.dirname(other!.root)).toBe(path.join(home, '.po', 'agent', 'po-space', 'users'));
    await host.uninstall([serverPlugin.name]);
    expect(session.resolve(PO_SPACE_CONTRACT)).toBeUndefined();
  });

  it('uses the effective host template library and creates a bundled report in a custom Space', async () => {
    const poHome = path.join(home, 'host-po');
    const host = await served('host', undefined, { PO_HOME: poHome });
    await host.install([serverPlugin]);
    const space = host.resolve(PO_SPACE_CONTRACT)!;
    const custom = await space.createSpace(caller, 'Team docs', signal);
    const handler = host.apiHandler('space')!;
    const send = (route: string, body?: object) =>
      handler.fetch(
        new Request(
          `https://po.test${route}`,
          body
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }
            : undefined,
        ),
      );
    const repoScaffolds = path.join(home, '.po', 'scaffolds');
    mkdirSync(repoScaffolds, { recursive: true });
    writeFileSync(path.join(repoScaffolds, 'settings.json'), JSON.stringify({ disabled: ['documents'] }));
    const list = async () =>
      (await (await send(`/templates?space=${custom.id}`)).json()) as { templates: { set: string; name: string }[] };
    expect((await list()).templates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ set: 'documents', name: 'report' }),
        expect.objectContaining({ set: 'documents', name: 'decision-record' }),
      ]),
    );
    const input = {
      space: custom.id,
      set: 'documents',
      boilerplate: 'report',
      variables: { title: '季度报告', question: 'What changed?' },
    };
    const expectedPath = 'documents/季度报告.md';
    const root = (await space.resolve(caller, custom.id, signal))!.root;
    expect(await (await send('/from-template', { ...input, preview: true })).json()).toMatchObject({
      path: expectedPath,
      pin: { sourceId: 'documents', origin: 'builtin', digest: expect.any(String) },
    });
    expect(existsSync(path.join(root, expectedPath))).toBe(false);
    expect((await send('/from-template', { ...input, expectedPath })).status).toBe(201);
    expect(readFileSync(path.join(root, expectedPath), 'utf8')).toContain('季度报告');
    const hostScaffolds = path.join(poHome, 'scaffolds');
    mkdirSync(hostScaffolds, { recursive: true });
    writeFileSync(path.join(hostScaffolds, 'settings.json'), JSON.stringify({ disabled: ['documents'] }));
    expect((await list()).templates).not.toContainEqual(expect.objectContaining({ set: 'documents' }));
    expect((await send('/from-template', { ...input, preview: true })).status).toBe(409);
  });

  it('keeps an admitted absolute PO_HOST_ARTIFACTS_DIR as Personal', async () => {
    const host = await served('host', undefined, { PO_HOST_ARTIFACTS_DIR: '/po-home/po-host-artifacts' });
    await host.install([serverPlugin]);
    const space = host.resolve(PO_SPACE_CONTRACT) as PoSpaceService;
    expect(await space.resolve(caller, 'personal', signal)).toEqual({ root: '/po-home/po-host-artifacts' });
  });

  it('provides nothing when only a session runs it', async () => {
    const session = await served('session', await served('host'));
    await session.install([serverPlugin]);
    expect(session.resolve(PO_SPACE_CONTRACT)).toBeUndefined();
  });

  it('keeps the host binding when every level also installs the package', async () => {
    const host = await served('host');
    await host.install([serverPlugin]);
    const workspace = await served('workspace', host);
    await workspace.install([serverPlugin]);
    const session = await served('session', workspace);
    await session.install([serverPlugin]);
    expect(
      (await (session.resolve(PO_SPACE_CONTRACT) as PoSpaceService).spaces(caller, signal)).map((s) => ({
        id: s.id,
        label: s.label,
        kind: s.kind,
      })),
    ).toEqual([{ id: 'personal', label: 'Personal', kind: 'personal' }]);
  });
});

it('isolates owner and provider changes until commit and discards aborted registrations', async () => {
  const values = new Map<object, unknown>();
  const swaps = new Map<object, () => void>();
  const factory: DiCellFactory = {
    createCell<S>(initial: S) {
      const cell = { read: (): S => values.get(cell) as S };
      values.set(cell, initial);
      return cell;
    },
    replace(cell, expected, next) {
      if (cell.read() !== expected) return false;
      values.set(cell, next);
      return true;
    },
    createSwap(cell, expected, next) {
      const swap = {} as PreparedCellSwap;
      swaps.set(swap, () => expect(factory.replace(cell, expected, next)).toBe(true));
      return swap;
    },
  };
  const live = createSpaceService(
    { path: testPath, personal: { root: '/owner' }, usersRoot: '/users' },
    undefined,
    undefined,
    undefined,
    factory,
  );
  const ann = { principal: { issuer: 'https://id', subject: 'ann' } };
  const snapshot = async (space: PoSpaceService) => [
    (await space.resolve(ann, 'personal', signal))?.root,
    (await space.resolve(ann, 'shared', signal))?.root,
  ];
  const previous = await snapshot(live);
  const next = ['/owner', '/shared'];
  const participant = live as typeof live & DiTransactionParticipant<typeof live>;
  for (const commit of [false, true]) {
    const stage = participant[DI_TX_PARTICIPANT_SYMBOL](Symbol());
    const clearOwner = stage.view.setOwner(() => ann.principal);
    const dispose = stage.view.registerProvider({
      id: 'shared',
      label: 'Shared',
      resolve: async () => ({ root: '/shared' }),
    });
    expect(await snapshot(stage.view)).toEqual(next);
    const prepared = stage.prepareCommit();
    expect(await snapshot(live)).toEqual(previous);
    if (commit) {
      for (const swap of prepared) swaps.get(swap)!();

      expect(await snapshot(live)).toEqual(next);
    } else await stage.abort();
    dispose();
    clearOwner();
    expect(await snapshot(live)).toEqual(previous);
  }
});

it('keeps native Windows roots and slash-separated Space IDs across drives and UNC shares', async () => {
  const windows = { ...testPath, ...path.win32 };
  const usersRoot = spaceUsersRoot(windows, { PI_CODING_AGENT_DIR: 'C:\\agent' }, 'C:\\Users\\test');
  expect(usersRoot).toBe(path.win32.join('C:\\agent', 'po-space', 'users'));
  for (const root of ['C:\\Personal', '\\\\server\\share\\Personal']) {
    const space = createSpaceService({ path: windows, personal: { root }, usersRoot });
    const find = (raw: string) => space.findSpaceFile?.({}, raw, signal);
    expect(await find(path.win32.join(root, 'notes', 'plan.md'))).toMatchObject({ root, id: 'notes/plan.md' });
    expect(await find(path.win32.join(root, '..', 'other.md'))).toBeUndefined();
    expect(await find('D:\\Personal\\other.md')).toBeUndefined();
  }
});
