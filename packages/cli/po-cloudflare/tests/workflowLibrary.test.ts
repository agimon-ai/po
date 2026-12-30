import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { sessionWorkflowLibrary, workflowDefinitionTable } from '../src/composition/workflowLibrary';
import { DestinationTaken } from '../src/dataTypes/doFileSystemErrors';

/** Durable Object SQL over an in-memory SQLite, as `vaultStore.test.ts` does. */
function memorySql(): SqlStorage {
  const db = new DatabaseSync(':memory:');
  return {
    exec: (query: string, ...bindings: (string | number)[]) => {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  } as unknown as SqlStorage;
}

const ada = { issuer: 'https://po.example', subject: 'ada', org: 'acme' };
const bob = { issuer: 'https://po.example', subject: 'bob', org: 'acme' };
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (value: string) => new TextEncoder().encode(value);

describe('workflow library', () => {
  it('keeps each person and org set apart and lets every member edit the org set', async () => {
    const store = workflowDefinitionTable(memorySql());
    let member = true;
    const adaSets = await sessionWorkflowLibrary(store, ada, 'acme', async () => member);
    const bobSets = await sessionWorkflowLibrary(store, bob, 'acme', async () => true);
    expect(adaSets.sources.map((entry) => entry.source)).toEqual(['org', 'personal']);
    const route = (sets: typeof adaSets, source: string) =>
      sets.routes.find((entry) => entry.root === sets.sources.find((item) => item.source === source)!.directory)!;

    const adaOrg = route(adaSets, 'org');
    const adaPersonal = route(adaSets, 'personal');
    await adaOrg.rows.put(`${adaOrg.root}/ship.workflow.yaml`, 'file', bytes('name: Ship\n'));
    await adaPersonal.rows.put(`${adaPersonal.root}/mine.workflow.yaml`, 'file', bytes('name: Mine\n'));

    // Bob sees the org's workflow and may change it, but not Ada's own.
    const bobOrg = route(bobSets, 'org');
    const shared = (await bobOrg.rows.children(bobOrg.root))[0]!;
    expect(text(await bobOrg.rows.load(shared))).toBe('name: Ship\n');
    await bobOrg.rows.put(shared.path, 'file', bytes('name: Ship it\n'));
    expect(text(await adaOrg.rows.load(shared))).toBe('name: Ship it\n');
    const bobPersonal = route(bobSets, 'personal');
    expect(await bobPersonal.rows.children(bobPersonal.root)).toEqual([]);

    // Removal takes effect on every operation, including a load using a row read while Ada was a member.
    member = false;
    const membershipError = /members of the org/;
    await expect(adaOrg.rows.children(adaOrg.root)).rejects.toThrow(membershipError);
    await expect(adaOrg.rows.get(shared.path)).rejects.toThrow(membershipError);
    await expect(adaOrg.rows.load(shared)).rejects.toThrow(membershipError);
    await expect(adaOrg.rows.put(shared.path, 'file', bytes('revoked write'))).rejects.toThrow(membershipError);
    await expect(adaOrg.rows.move(shared.path, `${adaOrg.root}/renamed.workflow.yaml`)).rejects.toThrow(
      membershipError,
    );
    await expect(adaOrg.rows.delete(shared.path)).rejects.toThrow(membershipError);
    expect(await bobOrg.rows.children(bobOrg.root)).toEqual([expect.objectContaining({ path: shared.path })]);
    expect(text(await bobOrg.rows.load(shared))).toBe('name: Ship it\n');
    expect((await adaPersonal.rows.children(adaPersonal.root)).map((row) => row.path)).toEqual([
      `${adaPersonal.root}/mine.workflow.yaml`,
    ]);

    await bobOrg.rows.delete(shared.path);
    expect(await bobOrg.rows.children(bobOrg.root)).toEqual([]);
  });

  it('gives an unattributed self-hosted session the one host set', async () => {
    const store = workflowDefinitionTable(memorySql());
    const sets = await sessionWorkflowLibrary(store, undefined, undefined, async () => false);
    expect(sets.sources).toEqual([{ source: 'host', directory: '/home/po/.po/workflows/host' }]);
    const [host] = sets.routes;
    await host!.rows.put(`${host!.root}/nightly.workflow.yml`, 'file', bytes('name: Nightly\n'));
    expect(await store.workflowDefinitions('host', 'host')).toEqual([
      expect.objectContaining({ name: 'nightly.workflow.yml' }),
    ]);
  });

  it('holds flat files only, refuses taken names when asked, and renames in place', async () => {
    const store = workflowDefinitionTable(memorySql());
    const [org] = (await sessionWorkflowLibrary(store, ada, 'acme', async () => true)).routes.filter((route) =>
      route.root.endsWith('/org'),
    );
    const at = (name: string) => `${org!.root}/${name}`;
    await expect(org!.rows.put(at('nested'), 'directory', null)).rejects.toThrow(/files only/);
    await expect(org!.rows.put(`${org!.root}/a/b.workflow.yaml`, 'file', bytes('x'))).rejects.toThrow(/subfolders/);
    await expect(org!.rows.put(at('../escape.yaml'), 'file', bytes('x'))).rejects.toThrow();
    // The folder itself exists already, as `createDir` expects.
    await org!.rows.put(org!.root, 'directory', null);

    await org!.rows.put(at('a.workflow.yaml'), 'file', bytes('one'));
    await expect(org!.rows.put(at('a.workflow.yaml'), 'file', bytes('two'), true)).rejects.toBeInstanceOf(
      DestinationTaken,
    );
    // A temporary file renamed over the workflow, as an atomic write does.
    await org!.rows.put(at('a.workflow.yaml.tmp'), 'file', bytes('three'));
    await org!.rows.move(at('a.workflow.yaml.tmp'), at('a.workflow.yaml'));
    expect((await org!.rows.children(org!.root)).map((row) => row.path)).toEqual([at('a.workflow.yaml')]);
    expect((await store.workflowDefinition('org', 'acme', 'a.workflow.yaml'))?.text).toBe('three');
    // A source another session already removed leaves the destination alone.
    await expect(org!.rows.move(at('gone.workflow.yaml'), at('a.workflow.yaml'))).rejects.toThrow(/no longer stored/);
    expect((await store.workflowDefinition('org', 'acme', 'a.workflow.yaml'))?.text).toBe('three');
    await org!.rows.delete(at('a.workflow.yaml'));
    expect(await org!.rows.get(at('a.workflow.yaml'))).toBeUndefined();
  });

  it('validates every argument at the owner, whatever a caller sends', async () => {
    const store = workflowDefinitionTable(memorySql());
    await expect(store.workflowDefinitions('team' as never, 'acme')).rejects.toThrow(/Unknown workflow set/);
    await expect(store.workflowDefinitions('org', '../acme')).rejects.toThrow(/Unknown workflow set/);
    await expect(store.putWorkflowDefinition('org', 'acme', '.hidden', 'x', false)).rejects.toThrow(/plain file name/);
    await expect(
      store.putWorkflowDefinition('org', 'acme', 'big.workflow.yaml', 'x'.repeat(256 * 1024 + 1), false),
    ).rejects.toThrow(/at most/);
  });
});
