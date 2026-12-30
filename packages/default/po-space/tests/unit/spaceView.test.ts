import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it } from 'vitest';

import {
  computersOfOwner,
  parseSpaceReference,
  spaceLabel,
  spaceTabId,
} from '../../src/extensions/(frontend)/_lib/spaceView';

afterEach(resetLocaleForTests);

it('translates built-in space labels through en/zh/en without changing provider names or identities', () => {
  registerLocaleCatalog('zh-CN', {
    'space.ui.personal': '个人',
    'space.ui.shared': '共享',
    'space.ui.title': '空间',
  });
  const shared = { id: 'shared', label: 'Shared' };
  for (const locale of ['en', 'zh-CN', 'en']) {
    setLocale(locale);
    expect(spaceLabel(shared.id, shared.label, t)).toBe(locale === 'zh-CN' ? '共享' : 'Shared');
    expect(spaceLabel('personal', 'Personal', t)).toBe(locale === 'zh-CN' ? '个人' : 'Personal');
    expect(spaceLabel('shared', 'Our custom space', t)).toBe('Our custom space');
    expect(spaceLabel('team', 'Shared', t)).toBe('Shared');
    expect(spaceLabel('team', 'Team custom name', t)).toBe('Team custom name');
    expect(spaceLabel('missing', undefined, t)).toBe(locale === 'zh-CN' ? '空间' : 'Space');
    expect(shared).toEqual({ id: 'shared', label: 'Shared' });
  }
});

describe('parseSpaceReference', () => {
  it('reads a space reference, with or without the mention sign', () => {
    expect(parseSpaceReference('space:team/plans/launch.md')).toEqual({ space: 'team', path: 'plans/launch.md' });
    expect(parseSpaceReference(' @space:personal/brief.md ')).toEqual({ space: 'personal', path: 'brief.md' });
  });

  it('opens the old host shelf reference in Personal', () => {
    expect(parseSpaceReference('@artifact:host/reports/brief.md')).toEqual({
      space: 'personal',
      path: 'reports/brief.md',
    });
  });

  it.each([
    'artifact:session/brief.md',
    'space:personal',
    'space:Team/brief.md',
    'space:personal/../secret',
    'space:personal/./brief.md',
    'space:personal//brief.md',
    'space:personal/brief.md/',
    'space:personal/dir\\brief.md',
    'space:personal/brief\u0000.md',
    'artifact:host/',
  ])('refuses %j', (reference) => {
    expect(parseSpaceReference(reference)).toBeUndefined();
  });
});

describe('spaceTabId', () => {
  it('keeps the same file in one tab and different spaces apart', () => {
    expect(spaceTabId('personal', 'a/b.md')).toBe(spaceTabId('personal', 'a/b.md'));
    expect(spaceTabId('personal', 'a:b')).not.toBe(spaceTabId('personal:a', 'b'));
  });
});

describe('computersOfOwner', () => {
  const ana = { issuer: 'https://id', subject: 'ana' };
  const ben = { issuer: 'https://id', subject: 'ben' };
  const laptop = { hostId: 'laptop', label: 'Laptop', person: ana };
  const studio = { hostId: 'studio', label: 'Studio', person: ana, connected: false };
  const shared = { hostId: 'shared', label: 'Shared', person: ben };
  const spare = { hostId: 'spare', label: 'Spare' };

  it('reads only the card person computers, never another person', () => {
    expect(computersOfOwner([laptop, studio, shared], 'laptop').map((c) => c.hostId)).toEqual(['laptop', 'studio']);
    expect(computersOfOwner([laptop, studio, shared], 'shared').map((c) => c.hostId)).toEqual(['shared']);
  });

  it('joins unlinked computers to the one account, or to each other when there are several', () => {
    expect(computersOfOwner([laptop, spare], 'spare').map((c) => c.hostId)).toEqual(['laptop', 'spare']);
    expect(computersOfOwner([laptop, shared, spare], 'spare').map((c) => c.hostId)).toEqual(['spare']);
  });

  it('reads nothing for an unknown card computer', () => {
    expect(computersOfOwner([laptop], undefined)).toEqual([]);
  });
});
