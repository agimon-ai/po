import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEnvironmentAdminNamespace } from '../../../src/services/environmentAdmin';
import { createEnvironmentStore, type EnvironmentStore } from '../../../src/services/environmentStore';
import { environmentNamespace } from '../../support/database';
import { environmentDatabase } from '../../support/database';
let db: Awaited<ReturnType<typeof environmentDatabase>>;
let store: EnvironmentStore;
const address = { profileId: 'default', caller: 'reports', key: 'enabled' };
beforeEach(async () => {
  db = await environmentDatabase();
  store = createEnvironmentStore({
    db: () => environmentNamespace(db),
    randomId: () => 'work',
    verifyUnused: async () => true,
  });
  store.settings.declare('reports', [{ key: 'enabled', type: 'boolean', label: 'Enabled' }]);
});
afterEach(async () => db.close());
function fixture() {
  let help = true;
  const signal = new AbortController().signal;
  const namespace = createEnvironmentAdminNamespace({
    sessionId: 's',
    signal,
    store: () => store,
    assertHelp() {
      if (!help) throw new Error('Help off');
    },
  });
  function bind(overrides: Partial<PoCodemodeRun> = {}) {
    return namespace.bind({
      sessionId: 's',
      caller: 'main',
      signal,
      onDispose() {},
      approvedCall: { approvalId: 'review', strictArgs: true },
      ...overrides,
    }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  }
  async function review(name: string, input: unknown) {
    const policy = namespace.approval![name]!;
    expect(policy).toMatchObject({ requirement: 'human', ownerOnly: true });
    expect(policy.conflictKey).toBeTruthy();
    const args = await policy.resolve!([input]);
    const card = await policy.describe(args[0], { arguments: args });
    expect(card.content).toBe(args[1]);
    return { args, card, replay: (overrides?: Partial<PoCodemodeRun>) => bind(overrides)[name]!(...args) };
  }
  return {
    bind,
    review,
    stop() {
      help = false;
    },
  };
}
describe('Help environment administration', () => {
  it('runs only the exact approved change, once, with current main-agent Help authority', async () => {
    const f = fixture();
    const proposal = await f.review('create', { key: 'work', label: 'Work' });
    expect(proposal.card.content).toContain('Work');
    await expect(proposal.replay({ caller: 'child' })).rejects.toThrow('approval');
    await expect(proposal.replay({ approvedCall: undefined })).rejects.toThrow('approval');
    await expect(f.bind().create!({ key: 'work', label: 'Changed' }, proposal.args[1])).rejects.toThrow(
      'review changed',
    );
    await proposal.replay();
    await expect(proposal.replay()).rejects.toThrow('review changed');
    const rename = await f.review('rename', { profileId: 'work', label: 'Office' });
    f.stop();
    expect(() => rename.replay()).toThrow('Help off');
    expect((await store.snapshot()).profiles[1]?.label).toBe('Work');
  });
  it('replays across reconnect, fences settings independently and refuses undeclared keys', async () => {
    const f = fixture();
    await expect(f.review('setSetting', { ...address, key: 'unknown', value: true })).rejects.toThrow();
    const proposal = await f.review('setSetting', { ...address, value: false });
    await fixture().bind().setSetting!(...proposal.args);
    expect(await f.bind().inspect!(address)).toEqual({ revision: 1, value: false });
    await expect(proposal.replay()).rejects.toThrow('review changed');
    await (await f.review('resetSetting', address)).replay();
    expect(await store.settings.read(address)).toEqual({ revision: 2 });
  });
  it('uses the catalog retirement and preference gates without session-switch access', async () => {
    const { review, bind } = fixture();
    expect(bind().switchSession).toBeUndefined();
    await (await review('create', { key: 'work', label: 'Work' })).replay();
    await (await review('rename', { profileId: 'work', label: 'Office' })).replay();
    await (await review('setPreference', { profileId: 'work' })).replay();
    await expect((await review('retire', { profileId: 'work' })).replay()).rejects.toThrow();
    await (await review('setPreference', { profileId: 'default' })).replay();
    await (await review('retire', { profileId: 'work' })).replay();
    expect(await bind().list!()).toMatchObject({ deleted: [{ label: 'Office' }] });
  });
});
