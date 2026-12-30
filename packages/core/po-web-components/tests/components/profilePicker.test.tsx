import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { ProfilePicker } from '../../src/components/ProfilePicker';

const PROFILES = [
  { name: 'work', sourceId: 'files' },
  { name: 'alex', identity: { name: 'Alex at Acme' }, sourceId: 'directory' },
];

const render = (props: Partial<Parameters<typeof ProfilePicker>[0]> = {}) =>
  renderToStaticMarkup(
    <ProfilePicker status="ready" profiles={PROFILES} value={undefined} onChange={vi.fn()} {...props} />,
  );

describe('ProfilePicker', () => {
  it('starts on the workspace default, never on a profile', () => {
    const html = render();
    expect(html).toContain('data-testid="profile-picker"');
    expect(html).toContain('Workspace default');
    expect(html).not.toContain('Alex at Acme');
  });

  it('names a resolved default and says when the session it starts is private', () => {
    const profiles = [
      { name: 'org:writer', identity: { name: 'Writer' }, sourceId: 'files' },
      { name: 'reviewer', identity: { name: 'My reviewer' }, sourceId: 'files', private: true as const },
    ];
    const note = 'Only you can see sessions started with this profile.';
    const privateDefault = render({ profiles, defaultProfile: 'reviewer' });
    expect(privateDefault).toContain('Default: My reviewer');
    expect(privateDefault).toContain(note);
    // The trigger announces the note, so a keyboard or screen-reader user hears it on focus.
    const described = privateDefault.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(described).toBeDefined();
    expect(privateDefault).toContain(`id="${described}"`);
    const sharedDefault = render({ profiles, defaultProfile: 'org:writer' });
    expect(sharedDefault).toContain('Default: Writer');
    expect(sharedDefault).not.toContain(note);
    expect(render({ profiles, value: 'reviewer' })).toContain(note);
    expect(render({ profiles, value: null, defaultProfile: 'reviewer' })).not.toContain(note);
    // A default the list does not hold falls back to the workspace wording.
    expect(render({ profiles, defaultProfile: 'gone' })).toContain('Workspace default');
  });
  it('shows an explicit choice on the trigger', () => {
    expect(render({ value: null })).toContain('No profile');
    expect(render({ value: 'alex' })).toContain('Alex at Acme');
  });

  it('shows loading without blocking a launch and without choosing anything', () => {
    const html = render({ status: 'loading', profiles: [] });
    expect(html).toContain('Loading profiles');
    expect(html).toContain('Workspace default');
    expect(html).not.toContain('disabled=""');
  });

  it('says plainly when profiles could not be loaded and that a session can still start', () => {
    const html = render({ status: 'unavailable', profiles: [] });
    expect(html).toContain('role="status"');
    expect(html).toContain('Profiles could not be loaded');
    expect(html).toContain('without one');
  });

  it('says so when only some profiles loaded, and stays quiet when all did', () => {
    expect(render({ status: 'unavailable' })).toContain('Some profiles could not be loaded');
    expect(render()).not.toContain('role="status"');
  });

  it('disables the trigger while a session is being created', () => {
    expect(render({ disabled: true })).toContain('disabled=""');
  });
  it('requires a named choice for coordinators without suggesting a default or profile-free launch', () => {
    const html = render({ required: true });
    expect(html).toContain('Choose a profile');
    expect(html).not.toContain('Profile (optional)');
    expect(html).not.toContain('Workspace default');
    expect(render({ required: true, value: 'alex' })).toContain('Alex at Acme');
    const unavailable = render({ required: true, status: 'unavailable', profiles: [] });
    expect(unavailable).toContain('Profiles could not be loaded');
    expect(unavailable).toContain('disabled=""');
    expect(unavailable).not.toContain('without one');
    expect(render({ required: true, profiles: [] })).toContain('No profiles are available');
  });
});
