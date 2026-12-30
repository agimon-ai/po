import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, it, expect } from 'vitest';

import { StyleRuleProposalStaleError } from '../../src/dataTypes/StyleRuleProposalStaleError';
import { createStoryRuleProposal } from '../../src/services/storyRuleProposal';

const request = {
  kind: 'propose-rule',
  projectPath: 'a',
  rule: { id: 'focus', rule: 'Show a visible focus ring.' },
  findingIds: ['finding'],
  reviewIds: ['review'],
  frameIds: ['frame'],
};
let root: string, service: ReturnType<typeof createStoryRuleProposal>;
const ledger = new Map<string, unknown>();
const config = 'style-system.config.yaml';
const before =
  'extends: web\nsubsystem:\n  id: checkout\n  review:\n    rubric:\n      - { id: contrast, rule: Check contrast } # preserve\n';
const shared = 'root: true\npresets:\n  web:\n    type: tailwind\n';
const read = (folder: string) => readFile(path.join(root, folder, config), 'utf8');
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'story-rule-'));
  await writeFile(path.join(root, config), shared);
  for (const folder of ['a', 'b', 'c']) {
    await mkdir(path.join(root, folder));
    await writeFile(path.join(root, folder, config), folder === 'a' ? before : 'extends: web\n');
  }
  ledger.clear();
  service = createStoryRuleProposal({
    fs: createNodePlatform().env(root),
    path,
    checkoutRoot: root,
    lookup: async (id) => ledger.get(id),
  });
});
afterEach(async () => rm(root, { recursive: true, force: true }));
it('requires a human for both the isolated change and its byte-exact rollback', async () => {
  const proposal = await service.build(request);
  expect(proposal).toMatchObject({
    findingIds: ['finding'],
    reviewIds: ['review'],
    frameIds: ['frame'],
    input: { targetPath: 'a/' + config, affectedSubsystems: ['checkout'] },
  });
  const { input } = proposal;
  await expect(service.policy.resolve!([input])).rejects.toThrow();
  ledger.set(input.proposalId, input);
  expect(service.policy.requirement).toBe('human');
  expect(typeof service.policy.conflictKey === 'function' && service.policy.conflictKey(input, [input])).toBe(
    'style-rule:a/' + config + '#' + input.proposalId,
  );
  expect(await service.policy.resolve!([input])).toEqual([input]);
  await expect(service.execute(input)).rejects.toThrow('Human approval');
  expect(await read('a')).toBe(before);
  const { rollback } = await service.execute(input, { approvalId: 'one' });
  expect(await read('a')).toContain(request.rule.rule);
  expect(await read('b')).toBe('extends: web\n');
  expect(await read('')).toBe(shared);
  await expect(service.execute(input, { approvalId: 'stale' })).rejects.toThrow(StyleRuleProposalStaleError);
  await expect(service.execute(rollback)).rejects.toThrow('Human approval');
  await service.policy.resolve!([rollback]);
  await service.execute(rollback, { approvalId: 'two' });
  expect(await read('a')).toBe(before);
});
it('only targets a shared preset explicitly, counting consumers but not local overrides', async () => {
  const { input } = await service.build({ ...request, projectPath: 'b', preset: 'web' });
  ledger.set(input.proposalId, input);
  expect(input.affectedSubsystems).toEqual(['b', 'c']);
  expect(input.targetPath).toBe(config);
  const { rollback } = await service.execute(input, { approvalId: 'one' });
  expect(await read('')).toContain('focus');
  await service.execute(rollback, { approvalId: 'two' });
  expect(await read('')).toBe(shared);
});
it('rejects malformed evidence, paths, patch tampering and pending drift before writing', async () => {
  await symlink(path.join(root, 'a'), path.join(root, 'alias'));
  for (const fields of [
    { kind: 'fix' },
    { findingIds: [] },
    { frameIds: [1] },
    { reviewIds: [] },
    { projectPath: 'alias' },
    { projectPath: '../a' },
    { projectPath: '.' },
    { extra: true },
  ])
    await expect(service.build({ ...request, ...fields })).rejects.toThrow();
  const { input } = await service.build(request);
  ledger.set(input.proposalId, input);
  for (const fields of [
    { supportingFindingIds: ['forged'] },
    { patch: input.patch + '+other' },
    { reversalPatch: 'bad' },
    { affectedSubsystems: ['b'] },
    { targetPath: config },
    { targetPath: 'b/' + config },
  ])
    await expect(service.policy.resolve!([{ ...input, ...fields }])).rejects.toThrow();
  await service.policy.resolve!([input]);
  await writeFile(path.join(root, 'a', config), before + '# changed');
  await expect(service.execute(input, { approvalId: 'one' })).rejects.toThrow(StyleRuleProposalStaleError);
  expect(await read('a')).toBe(before + '# changed');
});
