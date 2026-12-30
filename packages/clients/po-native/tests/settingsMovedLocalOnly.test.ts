import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-core/native', () => ({ t: (_key: string, english: string) => english }));
const { movedBuiltInSettings, withoutLocalOnly } = await import('../src/screens/localPlugins');

describe('movedBuiltInSettings', () => {
  it('never hides a built-in on the word of a catalog Settings did not name', () => {
    expect(movedBuiltInSettings(undefined, undefined)).toEqual([]);
  });
});

describe('withoutLocalOnly', () => {
  const panels = [{ id: 'a' }, { id: 'b', localOnly: true }];
  const sections = [
    { id: 's', fields: [{ id: 'x' }, { id: 'y', localOnly: true }] },
    { id: 'gone', fields: [{ id: 'z', localOnly: true }] },
  ];
  it('keeps everything on a computer with a local runtime', () => {
    expect(withoutLocalOnly(panels, sections, false)).toEqual({ panels, sections });
  });
  it('drops local-only panels, fields and emptied sections on a Po Cloud computer', () => {
    expect(withoutLocalOnly(panels, sections, true)).toEqual({
      panels: [{ id: 'a' }],
      sections: [{ id: 's', fields: [{ id: 'x' }] }],
    });
  });
});
