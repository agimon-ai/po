import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { makeWorkspaceEngine } from '../../src/services/workspaceEngine';
it('isolates opposing inputs within and across workspaces', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const other = Effect.runSync(makeWorkspaceEngine);
  expect(other).not.toBe(engine);
  const none = { kind: 'none' } as const;
  expect(engine.matchesExpectedIdentity(undefined, none)).toBe(true);
  expect(engine.matchesExpectedIdentity({ profileName: 'private' }, none)).toBe(false);
  expect(other.matchesExpectedIdentity(undefined, none)).toBe(true);
  expect(engine.matchesExpectedIdentity(undefined, none)).toBe(true);
});

it('reuses detached sibling definitions, rechecks persona sources and recovers after failure', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'profile-discovery-')));
  try {
    const platform = createNodePlatform();
    const files = platform.env(root);
    const config = path.join(root, '.po', 'profiles.yaml');
    const persona = path.join(root, 'agents', 'ada', 'profile.md');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.mkdirSync(path.dirname(persona), { recursive: true });
    const yaml = 'profiles:\n  roots: [agents]\n';
    fs.writeFileSync(config, yaml);
    const write = (name: string) => fs.writeFileSync(persona, '---\nname: ' + name + '\n---\nHello');
    write('Ada');
    const engine = Effect.runSync(makeWorkspaceEngine);
    let reads = 0;
    const read = files.readTextFile.bind(files);
    files.readTextFile = (file, ctx) => {
      if (file === persona) reads++;
      return read(file, ctx);
    };
    const load = (owner = engine) =>
      owner.discover(files, root, BACKGROUND_CONTEXT, path.join(root, 'home'), {}, platform.path);
    const first = await load();
    const cold = reads;
    first.profiles[0]!.name = 'mutated';
    reads = 0;
    expect((await load()).profiles[0]?.name).toBe('ada');
    expect(reads).toBeLessThan(cold);
    const warm = reads;
    const fresh = Effect.runSync(makeWorkspaceEngine);
    reads = 0;
    // Both calls start before the first filesystem await can settle.
    const [leader, sibling] = await Promise.all([load(fresh), load(fresh)]);
    expect(reads).toBe(cold + warm);
    expect(sibling.profiles).toEqual(leader.profiles);
    expect(sibling.profiles[0]).not.toBe(leader.profiles[0]);
    reads = 0;
    await load(Effect.runSync(makeWorkspaceEngine));
    expect(reads).toBe(cold);
    write('Eve');
    reads = 0;
    await load();
    expect(reads).toBeGreaterThanOrEqual(cold);
    fs.writeFileSync(config, 'profiles: [');
    await expect(load()).rejects.toThrow();
    fs.writeFileSync(config, yaml);
    expect((await load()).profiles).toHaveLength(1);
    fs.writeFileSync(
      config,
      yaml + '  entries:\n    ada:\n      persona: agents/ada\n      env:\n        MODE: private\n',
    );
    const local = await load();
    expect(local.profiles[0]?.env.MODE).toBe('private');
    reads = 0;
    await load();
    expect(reads).toBeGreaterThanOrEqual(cold);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
