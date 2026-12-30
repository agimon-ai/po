import { describe, expect, it } from 'vitest';

import { filterPickerItems } from '../../src/lib/picker';
import {
  DEFAULT_PROFILE_VALUE,
  inlineProfileIcon,
  launchProfileChoice,
  loadProfileCatalog,
  NO_PROFILE_VALUE,
  profileChoiceLabel,
  profileChoiceOf,
  profilePickerItems,
  profileValueOf,
} from '../../src/lib/profilePicker';

const PROFILES = [
  { name: 'work', sourceId: 'files' },
  { name: 'alex', identity: { name: 'Alex at Acme' }, sourceId: 'directory' },
];

describe('profile picker choices', () => {
  it('keeps omitted, explicit none and a named profile apart', () => {
    expect(profileValueOf(undefined)).toBe(DEFAULT_PROFILE_VALUE);
    expect(profileValueOf(null)).toBe(NO_PROFILE_VALUE);
    expect(profileValueOf('work')).toBe('profile:work');
    expect(profileChoiceOf(DEFAULT_PROFILE_VALUE)).toBeUndefined();
    expect(profileChoiceOf(NO_PROFILE_VALUE)).toBeNull();
    expect(profileChoiceOf('profile:work')).toBe('work');
  });

  it('cannot confuse a profile literally named "none" or "default" with a sentinel', () => {
    expect(profileChoiceOf(profileValueOf('none'))).toBe('none');
    expect(profileChoiceOf(profileValueOf('default'))).toBe('default');
    expect(profileValueOf('none')).not.toBe(NO_PROFILE_VALUE);
    expect(profileValueOf('default')).not.toBe(DEFAULT_PROFILE_VALUE);
  });

  it('lists the workspace default and No profile first, then profiles in the order given, with no preselection', () => {
    const items = profilePickerItems(PROFILES);
    expect(items.map((item) => item.value)).toEqual([
      DEFAULT_PROFILE_VALUE,
      NO_PROFILE_VALUE,
      'profile:work',
      'profile:alex',
    ]);
    expect(items.map((item) => item.title)).toEqual(['Workspace default', 'No profile', 'work', 'Alex at Acme']);
    expect(items[3]?.subtitle).toBe('alex');
    expect(items[2]?.subtitle).toBeUndefined();
  });

  it('shows the role and contact under the full name, and filtering finds name, role, contact and slug', () => {
    const alex = {
      name: 'alex-design',
      identity: { name: 'Alex Rivera', role: 'Video & visual concepts', contact: 'alex@example.com' },
      sourceId: 'directory',
    };
    const items = profilePickerItems([alex]);
    expect(items[2]).toEqual({
      value: 'profile:alex-design',
      title: 'Alex Rivera',
      subtitle: 'Video & visual concepts · alex@example.com',
    });
    for (const query of ['alex rivera', 'visual', 'example.com', 'alex-design'])
      expect(filterPickerItems(items, query).map((item) => item.value)).toContain('profile:alex-design');
    expect(profileChoiceLabel('alex-design', [alex])).toBe('Alex Rivera');
  });
  it('offers the two base choices while profiles are loading or missing', () => {
    expect(profilePickerItems([]).map((item) => item.value)).toEqual([DEFAULT_PROFILE_VALUE, NO_PROFILE_VALUE]);
  });

  it('labels the trigger with the current choice', () => {
    expect(profileChoiceLabel(undefined, PROFILES)).toBe('Workspace default');
    expect(profileChoiceLabel(null, PROFILES)).toBe('No profile');
    expect(profileChoiceLabel('alex', PROFILES)).toBe('Alex at Acme');
    // A name the list no longer holds still shows itself rather than pretending nothing is chosen.
    expect(profileChoiceLabel('gone', PROFILES)).toBe('gone');
  });

  it('submits the default it showed, so a later default change cannot swap a private launch for a shared one', () => {
    const profiles = [
      { name: 'org:writer', sourceId: 'files' },
      { name: 'mine', sourceId: 'files', private: true as const },
    ];
    // The picker said "Default: mine"; the session starts with mine even if the saved default is now org:writer.
    expect(launchProfileChoice(undefined, profiles, 'mine')).toBe('mine');
    expect(launchProfileChoice(null, profiles, 'mine')).toBeNull();
    expect(launchProfileChoice('org:writer', profiles, 'mine')).toBe('org:writer');
    // An unnamed or unlisted default stays omitted, so a host that cannot say keeps its own default.
    expect(launchProfileChoice(undefined, profiles)).toBeUndefined();
    expect(launchProfileChoice(undefined, profiles, 'gone')).toBeUndefined();
  });
});

describe('profile avatars', () => {
  it('allows only bounded inline PNG, JPEG, GIF and WebP data URLs', () => {
    for (const type of ['png', 'jpeg', 'gif', 'webp'])
      expect(inlineProfileIcon(`data:image/${type};base64,AA==`)).toBe(`data:image/${type};base64,AA==`);
    for (const value of [
      'https://cdn.example.test/a.png',
      'data:image/svg+xml;base64,PHN2Zy8+',
      'data:image/png,raw',
      'javascript:alert(1)',
      'mail',
      `data:image/png;base64,${'A'.repeat(262_144)}`,
      7,
    ])
      expect(inlineProfileIcon(value)).toBeUndefined();
  });
});

describe('loading the profile catalog', () => {
  const signal = () => new AbortController().signal;

  it('keeps only the allowed fields of a ready catalog', async () => {
    const state = await loadProfileCatalog(
      async () => ({
        readiness: 'ready',
        profiles: [
          {
            name: 'work',
            sourceId: 'files',
            env: { SECRET: 'x' },
            personaPrompt: 'p',
            identity: { name: 'W', icon: 'data:image/png;base64,AA==', role: 'R', contact: 'w@example.test', extra: 1 },
          },
          { name: 'remote', sourceId: 'files', identity: { name: 'R', icon: 'https://cdn.example.test/r.png' } },
        ],
      }),
      signal(),
    );
    expect(state).toEqual({
      status: 'ready',
      profiles: [
        {
          name: 'work',
          sourceId: 'files',
          identity: { name: 'W', icon: 'data:image/png;base64,AA==', role: 'R', contact: 'w@example.test' },
        },
        { name: 'remote', sourceId: 'files', identity: { name: 'R' } },
      ],
    });
    expect(JSON.stringify(state)).not.toContain('SECRET');
    expect(JSON.stringify(state)).not.toContain('personaPrompt');
  });

  it('keeps a private mark and a default only when it names a listed profile', async () => {
    const load = (defaultProfile: unknown) =>
      loadProfileCatalog(
        async () => ({
          readiness: 'ready',
          defaultProfile,
          profiles: [
            { name: 'mine', sourceId: 'files', private: true },
            { name: 'shared', sourceId: 'files', private: 'yes' },
          ],
        }),
        signal(),
      );
    expect(await load('mine')).toEqual({
      status: 'ready',
      defaultProfile: 'mine',
      profiles: [
        { name: 'mine', sourceId: 'files', private: true },
        { name: 'shared', sourceId: 'files' },
      ],
    });
    for (const unlisted of ['someone-else', 42, null])
      expect(await load(unlisted)).not.toHaveProperty('defaultProfile');
  });
  it('reports unavailable readiness while still listing what is available', async () => {
    const state = await loadProfileCatalog(
      async () => ({ readiness: 'unavailable', profiles: [{ name: 'work', sourceId: 'files' }] }),
      signal(),
    );
    expect(state).toEqual({ status: 'unavailable', profiles: [{ name: 'work', sourceId: 'files' }] });
  });

  it('treats a failed or malformed answer as unavailable with nothing listed', async () => {
    for (const load of [
      async () => {
        throw new Error('offline');
      },
      async () => ({ readiness: 'ready' }),
      async () => ({ readiness: 'ready', profiles: 'nope' }),
      async () => ({ readiness: 'maybe', profiles: [] }),
      async () => null,
    ])
      expect(await loadProfileCatalog(load as never, signal())).toEqual({ status: 'unavailable', profiles: [] });
  });

  it('skips entries without a usable name or source and repeats of a name', async () => {
    const state = await loadProfileCatalog(
      async () => ({
        readiness: 'ready',
        profiles: [
          { name: '', sourceId: 'files' },
          { name: 'a' },
          { name: 'a', sourceId: 'files' },
          { name: 'a', sourceId: 'other' },
          { name: 5, sourceId: 'files' },
        ],
      }),
      signal(),
    );
    expect(state).toEqual({ status: 'ready', profiles: [{ name: 'a', sourceId: 'files' }] });
  });

  it('hands the request an abort signal and reports abort as cancelled', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const pending = loadProfileCatalog(
      (requestSignal) =>
        new Promise((_, reject) => {
          seen = requestSignal;
          requestSignal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      controller.signal,
    );
    controller.abort();
    expect(seen).toBe(controller.signal);
    expect(await pending).toBeUndefined();
  });
});
