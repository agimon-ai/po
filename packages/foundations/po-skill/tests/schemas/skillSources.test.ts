import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import { createPoSkillSourcesService, PO_SKILL_SOURCES_CONTRACT } from '../../src/schemas/skillSources';

describe('Po skill-sources service', () => {
  it('replaces a source and makes stale disposal harmless', () => {
    const service = createPoSkillSourcesService('skills-generation');
    const changed = vi.fn();
    service.subscribe(changed);
    const original = service.register({ source: '@agimon-ai/workflow', directories: ['/old'] });
    const replacement = service.register({ source: '@agimon-ai/workflow', directories: ['/new'] });

    original.dispose();
    expect(service.list()).toEqual([{ source: '@agimon-ai/workflow', directories: ['/new'] }]);
    replacement.dispose();
    expect(service.list()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('rejects malformed generations and contributions and use after disposal', () => {
    expect(() => createPoSkillSourcesService('')).toThrow(/valid generation/u);
    expect(() => createPoSkillSourcesService('x'.repeat(257))).toThrow(/valid generation/u);

    const service = createPoSkillSourcesService('skills-generation');
    expect(() => service.register({ source: '', directories: ['/skills'] })).toThrow(TypeError);
    expect(() => service.register({ source: '@agimon-ai/workflow', directories: [''] })).toThrow(TypeError);
    service.dispose();
    service.dispose();
    expect(() => service.register({ source: '@agimon-ai/workflow', directories: ['/skills'] })).toThrow(/disposed/u);
  });

  it('sorts isolated snapshots and stops notifying unsubscribed listeners', () => {
    const service = createPoSkillSourcesService('skills-generation');
    const changed = vi.fn();
    const unsubscribe = service.subscribe(changed);
    const second = service.register({ source: 'z-source', directories: ['/z'] });
    service.register({ source: 'a-source', directories: ['/a'] });

    const listed = service.list();
    expect(listed.map(({ source }) => source)).toEqual(['a-source', 'z-source']);
    expect(listed[0]).not.toBe(service.list()[0]);
    unsubscribe();
    expect(unsubscribe()).toBe(false);
    second.dispose();
    second.dispose();
    expect(changed).toHaveBeenCalledTimes(2);
    service.dispose();
  });

  it('is discoverable only while the provider binding is live', async () => {
    const root = await PoServerScope.open('session');
    const service = createPoSkillSourcesService('skills-generation');
    const release = await root.bind(PO_SKILL_SOURCES_CONTRACT, service);

    expect(root.resolve(PO_SKILL_SOURCES_CONTRACT)).toBe(service);
    await release();
    expect(root.resolve(PO_SKILL_SOURCES_CONTRACT)).toBeUndefined();
    await root.dispose();
  });
});
