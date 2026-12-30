import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import {
  createPoHelpService,
  PO_HELP_ERROR_CODE,
  PO_HELP_MAX_CONTRIBUTORS,
  PO_HELP_CONTRACT,
  type PoHelpContribution,
} from '../../../src/schemas/helpService';

function contribution(source = '@agimon-ai/example-help', moduleUrl = 'file:///packages/example/dist/extension.mjs') {
  return {
    source,
    moduleUrl,
    skills: [{ name: 'example-help', description: 'Explain the example package.' }],
  } satisfies PoHelpContribution;
}

describe('Po Help service', () => {
  it('queries the live skill consumer and fences reader replacement, revisions, and disposal', async () => {
    const service = createPoHelpService('skills');
    const skill = {
      source: '@fixture/help',
      name: 'help',
      description: 'Help',
      filePath: '/fixture/SKILL.md',
      baseDir: '/fixture',
    };
    expect(await service.inspectSkills()).toEqual([]);
    service.publish({ activation: 'active', skills: [skill], diagnostics: [] });
    expect(await service.inspectSkills()).toBeUndefined();
    const stale = service.bindSkillInventory(async () => []);
    const unbind = service.bindSkillInventory(async () => [skill.filePath]);
    stale();
    const accepted = await service.inspectSkills();
    expect(accepted).toEqual([skill]);
    (accepted![0] as { name: string }).name = 'changed';
    expect((await service.inspectSkills())![0]!.name).toBe('help');
    unbind();
    expect(await service.inspectSkills()).toBeUndefined();
    let resolve!: (paths: string[]) => void;
    service.bindSkillInventory(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const reading = service.inspectSkills();
    service.publish({ activation: 'inactive', skills: [], diagnostics: [] });
    resolve([skill.filePath]);
    expect(await reading).toBeUndefined();
    service.dispose();
    expect(await service.inspectSkills()).toBeUndefined();
    expect(() => service.bindSkillInventory(async () => [])).toThrow('disposed');
  });
  it('replaces one source atomically and fences stale disposal', () => {
    const service = createPoHelpService('help-generation');
    const changed = vi.fn();
    service.subscribeContributions(changed);
    const original = service.register(contribution('@agimon-ai/reload-help', 'file:///old.mjs'));
    const replacement = service.register(contribution('@agimon-ai/reload-help', 'file:///new.mjs'));

    original.dispose();
    expect(service.listContributions()).toEqual([contribution('@agimon-ai/reload-help', 'file:///new.mjs')]);
    replacement.dispose();
    expect(service.listContributions()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('validates duplicate descriptors and inactive snapshots', () => {
    const service = createPoHelpService('help-generation');
    const duplicate = contribution();
    duplicate.skills.push({ ...duplicate.skills[0]! });

    expect(() => service.register(duplicate)).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.duplicateSkill }),
    );
    expect(() =>
      service.publish({
        activation: 'inactive',
        skills: [
          {
            source: '@agimon-ai/example-help',
            name: 'example-help',
            description: 'Explain the example package.',
            filePath: '/cache/example-help/SKILL.md',
            baseDir: '/cache/example-help',
          },
        ],
        diagnostics: [],
      }),
    ).toThrowError(expect.objectContaining({ code: PO_HELP_ERROR_CODE.inactiveSnapshot }));
  });

  it('publishes cloned snapshots to live subscribers', () => {
    const service = createPoHelpService('help-generation');
    const changed = vi.fn();
    service.subscribeSnapshot(changed);
    const published = service.publish({
      activation: 'active',
      skills: [
        {
          source: '@agimon-ai/example-help',
          name: 'example-help',
          description: 'Explain the example package.',
          filePath: '/cache/example-help/SKILL.md',
          baseDir: '/cache/example-help',
        },
      ],
      diagnostics: [],
    });

    expect(published).toMatchObject({ hostGeneration: 'help-generation', revision: 1, activation: 'active' });
    expect(changed).toHaveBeenCalledWith(published);
    expect(service.getSnapshot()).not.toBe(published);
  });

  it('is discoverable only while the provider binding is live', async () => {
    const root = await PoServerScope.open('session');
    const service = createPoHelpService('help-generation');
    const release = await root.bind(PO_HELP_CONTRACT, service);

    expect(root.resolve(PO_HELP_CONTRACT)).toBe(service);
    await release();
    expect(root.resolve(PO_HELP_CONTRACT)).toBeUndefined();
    await root.dispose();
  });

  it('rejects invalid generations and malformed contributions with typed errors', () => {
    expect(() => createPoHelpService('')).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.invalidGeneration }),
    );

    const service = createPoHelpService('help-generation');
    expect(() => service.register({ ...contribution(), source: '' })).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.invalidContribution }),
    );
    expect(() => service.register(undefined as unknown as PoHelpContribution)).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.invalidContribution }),
    );
  });

  it('bounds contributors without blocking a same-source reload', () => {
    const service = createPoHelpService('bounded-help');
    for (let index = 0; index < PO_HELP_MAX_CONTRIBUTORS; index += 1) {
      service.register(contribution(`@test/help-${String(index).padStart(2, '0')}`));
    }

    expect(service.listContributions()).toHaveLength(PO_HELP_MAX_CONTRIBUTORS);
    expect(() => service.register(contribution('@test/help-overflow'))).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.contributorLimit }),
    );
    expect(() => service.register(contribution('@test/help-00', 'file:///replacement.mjs'))).not.toThrow();
  });

  it('isolates published state and rejects malformed snapshots', () => {
    const service = createPoHelpService('snapshot-help');
    const changed = vi.fn();
    const unsubscribe = service.subscribeSnapshot(changed);
    const skill = {
      source: '@test/help',
      name: 'example-help',
      description: 'Explain the example package.',
      filePath: '/cache/example-help/SKILL.md',
      baseDir: '/cache/example-help',
    };
    const published = service.publish({
      activation: 'degraded',
      skills: [skill],
      diagnostics: [{ source: '@test/help', code: 'READ_FAILED', message: 'Could not read the skill.' }],
    });

    published.skills[0]!.description = 'consumer mutation';
    published.diagnostics[0]!.message = 'consumer mutation';
    expect(service.getSnapshot()).toMatchObject({
      activation: 'degraded',
      skills: [{ description: 'Explain the example package.' }],
      diagnostics: [{ message: 'Could not read the skill.' }],
    });
    unsubscribe();
    service.publish({ activation: 'active', skills: [], diagnostics: [] });
    expect(changed).toHaveBeenCalledTimes(1);

    expect(() =>
      service.publish({ activation: 'active', skills: [{ ...skill, name: 'INVALID NAME' }], diagnostics: [] }),
    ).toThrowError(expect.objectContaining({ code: PO_HELP_ERROR_CODE.invalidSnapshot }));
  });

  it('makes subscriptions, handles, and disposal safely idempotent', () => {
    const service = createPoHelpService('disposed-help');
    const changed = vi.fn();
    const unsubscribe = service.subscribeContributions(changed);
    const handle = service.register(contribution());

    unsubscribe();
    unsubscribe();
    handle.dispose();
    handle.dispose();
    expect(changed).toHaveBeenCalledTimes(1);

    service.dispose();
    service.dispose();
    expect(() => service.register(contribution())).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.disposed }),
    );
    expect(() => service.subscribeContributions(vi.fn())).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.disposed }),
    );
    expect(() => service.subscribeSnapshot(vi.fn())).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.disposed }),
    );
    expect(() => service.publish({ activation: 'inactive', skills: [], diagnostics: [] })).toThrowError(
      expect.objectContaining({ code: PO_HELP_ERROR_CODE.disposed }),
    );
  });
});
