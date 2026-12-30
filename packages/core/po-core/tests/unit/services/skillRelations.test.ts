import { describe, expect, it } from 'vitest';

import { resolveSkillRelations, skillRelationIndex } from '../../../src/services/skillRelations';

describe('resolveSkillRelations', () => {
  it('shares the target lookup, not the source data or permissions of a different selection', () => {
    const targets = [
      { name: 'first', path: '/a/SKILL.md' },
      { name: 'last', path: '/a/SKILL.md' },
    ];
    const resolve = skillRelationIndex(targets);
    const source = { name: 'caller', path: '/b/SKILL.md', skillLinks: ['../a/SKILL.md', '@skill:first'] };
    expect(resolve(source).relations.map((r) => r.skill)).toEqual(['last', 'first']);
    expect(resolve({ ...source, skillLinks: [] }).relations).toEqual([]);
    expect(skillRelationIndex([])(source).diagnostics).toHaveLength(2);
    expect(resolve(source).diagnostics).toEqual([]);
  });
  it('stays quiet about a missing conditional target but still reports real typos', () => {
    const [wake] = resolveSkillRelations([
      {
        name: 'wake',
        path: '/skills/wake/SKILL.md',
        relations: [{ kind: 'references', skill: 'objectives', evidence: 'declared', conditional: true }],
        skillLinks: ['@skill:objectives', '@skill:typo'],
      },
    ]);
    expect(wake!.diagnostics).toEqual(['Unresolved skill link: @skill:typo']);
    expect(wake!.relations).toEqual([
      { kind: 'references', skill: 'objectives', evidence: 'declared', conditional: true },
    ]);
  });

  it('reports an unconditional missing declared target', () => {
    const [wake] = resolveSkillRelations([
      {
        name: 'wake',
        path: '/skills/wake/SKILL.md',
        relations: [{ kind: 'references', skill: 'objectives', evidence: 'declared' }],
        skillLinks: ['@skill:objectives'],
      },
    ]);
    expect(wake!.diagnostics).toEqual([
      'Unresolved skill link: @skill:objectives',
      'Unresolved skill target: objectives',
    ]);
  });
});
