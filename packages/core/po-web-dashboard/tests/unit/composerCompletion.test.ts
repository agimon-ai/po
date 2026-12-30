import { describe, expect, it } from 'vitest';

import { commandCompletions, fileCompletions, triggerTokenAt } from '../../src/web/lib/composerCompletion';

describe('composerCompletion', () => {
  it('finds commands and skills only at the start, files anywhere', () => {
    expect(triggerTokenAt('/comp', 5)).toEqual({ kind: 'command', start: 0, query: 'comp' });
    expect(triggerTokenAt('$po', 3)).toEqual({ kind: 'skill', start: 0, query: 'po' });
    expect(triggerTokenAt('see @src/a', 10)).toEqual({ kind: 'file', start: 4, query: 'src/a' });
    expect(triggerTokenAt('run /comp', 9)).toBeNull();
    expect(triggerTokenAt('plain', 5)).toBeNull();
  });

  it('browses skills as $name but inserts the real /skill:name, sorted before the cap', () => {
    const commands = [
      { name: 'skill:zeta', description: 'z' },
      { name: 'compact', description: 'c' },
      ...Array.from({ length: 25 }, (_, index) => ({
        name: `skill:a${String(index).padStart(2, '0')}`,
        description: '',
      })),
    ];
    const skills = commandCompletions(commands, 'skill', '');
    expect(skills).toHaveLength(20);
    expect(skills[0]).toEqual({ insert: '/skill:a00 ', label: '$a00', detail: '' });
    expect(commandCompletions(commands, 'skill', 'ZE')).toEqual([
      { insert: '/skill:zeta ', label: '$zeta', detail: 'z' },
    ]);
    expect(commandCompletions(commands, 'command', '')).toEqual([
      { insert: '/compact ', label: '/compact', detail: 'c' },
    ]);
    expect(fileCompletions(['a.ts'])).toEqual([{ insert: '@a.ts ', label: '@a.ts' }]);
    // Plugin-owned references come first, and the whole list stays bounded.
    const files = Array.from({ length: 30 }, (_, index) => `f${String(index)}.ts`);
    const items = fileCompletions(files, [{ path: 'artifact:plan.md', detail: 'Artifact' }]);
    expect(items[0]).toEqual({ insert: '@artifact:plan.md ', label: '@artifact:plan.md', detail: 'Artifact' });
    expect(items).toHaveLength(20);
  });
});
