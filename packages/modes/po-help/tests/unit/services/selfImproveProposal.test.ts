import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [contribution] = migrations;
import { createImprovementStore } from '../../../src/services/improvementStore';
import type { ImprovementStore } from '../../../src/services/improvementStore/type';
import { createSelfImproveNamespace } from '../../../src/services/selfImproveNamespace';

type Members = Record<string, (input?: unknown) => Promise<Record<string, unknown>>>;
const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

const run = (approved = false, caller: 'main' | 'child' = 'main'): PoCodemodeRun => ({
  sessionId: 'one',
  caller,
  signal: new AbortController().signal,
  onDispose: vi.fn(),
  ...(approved ? { approvedCall: { approvalId: 'a' } } : {}),
});

async function setup(options: { db?: boolean; fs?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-help-improve-')));
  temporaries.push(root);
  let store: ImprovementStore | undefined;
  if (options.db !== false) {
    const db = await createTestPoDb();
    const namespace = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-help' });
    await namespace.migrate(contribution.migrations, models);
    store = createImprovementStore(scopedNamespace(namespace));
  }
  const platform = createNodePlatform();
  const refresh = vi.fn(async () => undefined);
  const reload = vi.fn();
  let id = 0;
  const namespace = createSelfImproveNamespace({
    sessionId: 'one',
    service: { reload, refresh },
    failures: () => [],
    assertActive: () => undefined,
    proposals: {
      path: platform.path,
      fs: () => (options.fs === false ? undefined : platform.env(root)),
      store: () => store,
      configRoot: root,
      homeDirectory: path.join(root, 'home'),
      newId: () => `p${String(++id)}`,
    },
  });
  const policy = (name: string) => namespace.approval![name] as PoApprovalPolicy;
  /** What the approval gate does: resolve, describe, then replay the resolved arguments once approved. */
  const approve = async (name: string, input: unknown) => {
    const args = await policy(name).resolve!([input]);
    const card = await policy(name).describe(args[0], { arguments: args });
    const result = await (namespace.bind(run(true)) as Members)[name]!(args[0]);
    return { args, card, result };
  };
  return { root, namespace, policy, approve, refresh, reload, store: () => store };
}

const skill = (content: string) => ({
  target: 'skill',
  path: '.po/skills/review/SKILL.md',
  content,
  gap: 'Agents miss the review checklist.',
  rationale: 'One pinned step.',
  verification: 'Load the skill and run a review.',
});

describe('selfImprove proposals', () => {
  it('pins owner-only approval and puts the verbatim diff in content', async () => {
    const { policy, root } = await setup();
    expect(policy('propose')).toMatchObject({ requirement: 'human', ownerOnly: true });
    expect(policy('rollback')).toMatchObject({ requirement: 'human', ownerOnly: true });
    expect('evidenceRequired' in (await policy('propose').describe({}))).toBe(false);
    const args = await policy('propose').resolve!([skill('step one\n')]);
    const card = await policy('propose').describe(args[0], { arguments: args });
    expect(card.content).toBe('--- /dev/null\n+++ b/.po/skills/review/SKILL.md\n@@ -0,0 +1,1 @@\n+step one\n');
    expect(card.details).toContainEqual({ label: 'Undo', value: "selfImprove.rollback({ proposalId: 'p1' })" });
    expect(fs.existsSync(path.join(root, '.po/skills/review/SKILL.md'))).toBe(false);
  });

  it('applies, refreshes the session, records outcomes and rolls back byte for byte', async () => {
    const { root, approve, refresh, reload, namespace } = await setup();
    const file = path.join(root, 'AGENTS.md');
    const original = 'keep\r\nthis  \n\nexact\n';
    fs.writeFileSync(file, original);
    const proposed = await approve('propose', { ...skill('keep\nnew\n'), target: 'model-guidance', path: 'AGENTS.md' });
    expect(proposed.result).toMatchObject({ proposalId: 'p1', state: 'applied' });
    expect(fs.readFileSync(file, 'utf8')).toBe('keep\nnew\n');
    await vi.waitFor(() =>
      expect(refresh).toHaveBeenCalledWith({ sessionId: 'one', axes: ['preset', 'domains', 'profile'] }),
    );
    expect(reload).not.toHaveBeenCalled();
    const main = namespace.bind(run()) as Members;
    const recorded = await main.recordOutcome!({ proposalId: 'p1', verdict: 'improved', evidence: 'review passed' });
    expect(recorded.outcomes).toMatchObject([{ verdict: 'improved', evidence: 'review passed' }]);
    const rolled = await approve('rollback', { proposalId: 'p1' });
    expect(rolled.card.content).toContain('-new');
    expect(rolled.result).toMatchObject({ state: 'rolled-back' });
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    const { proposals } = await main.proposals!();
    expect((proposals as { state: string }[])[0]!.state).toBe('rolled-back');
  });

  it('removes a file the proposal created when rolled back, and warns on later edits', async () => {
    const { root, approve } = await setup();
    await approve('propose', skill('one\n'));
    const file = path.join(root, '.po/skills/review/SKILL.md');
    fs.writeFileSync(file, 'edited\n');
    const rolled = await approve('rollback', { proposalId: 'p1' });
    expect(rolled.card.details).toContainEqual(expect.objectContaining({ label: 'Warning' }));
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses drift since the card, unapproved and child calls, and profiles', async () => {
    const { root, policy, namespace, store } = await setup();
    const args = await policy('propose').resolve!([
      { ...skill('a: 1\n'), target: 'presets', path: undefined, content: 'preset: {}\n' },
    ]);
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(path.join(root, '.po/presets.yaml'), 'preset: {}\nlayers: {}\n');
    await expect((namespace.bind(run(true)) as Members).propose!(args[0])).rejects.toThrow(
      'changed since it was proposed',
    );
    expect((await store()!.get('p1'))?.proposal.state).toBe('failed');
    await expect((namespace.bind(run()) as Members).propose!(args[0])).rejects.toThrow("host owner's approval");
    await expect((namespace.bind(run(true, 'child')) as Members).propose!(args[0])).rejects.toThrow('main agent');
    await expect(policy('propose').resolve!([{ ...skill('x'), target: 'profiles' }])).rejects.toThrow('profileAdmin');
    await expect(
      policy('propose').resolve!([{ ...skill('x'), target: 'skill', path: '../escape/skills/a/SKILL.md' }]),
    ).rejects.toThrow();
    await expect(
      policy('propose').resolve!([{ ...skill('x'), target: 'presets', path: undefined, content: 'a: [' }]),
    ).rejects.toThrow('invalid');
  });

  it('refuses replayed bytes that differ from the approved digest', async () => {
    const { policy, namespace } = await setup();
    const args = await policy('propose').resolve!([skill('one\n')]);
    const tampered = { ...(args[0] as object), content: 'two\n' };
    await expect((namespace.bind(run(true)) as Members).propose!(tampered)).rejects.toThrow('do not match');
  });

  it('fails closed when po/db or po/fs is unbound', async () => {
    for (const unbound of [{ db: false }, { fs: false }]) {
      const { policy, namespace } = await setup(unbound);
      await expect(policy('propose').resolve!([skill('x\n')])).rejects.toThrow('po/db and po/fs');
      await expect((namespace.bind(run()) as Members).recordOutcome!({})).rejects.toThrow('po/db and po/fs');
    }
  });
});
