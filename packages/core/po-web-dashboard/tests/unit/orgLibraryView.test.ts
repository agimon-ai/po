import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import {
  OrgLibraryView,
  type OrgLibraryItem,
  type OrgLibraryViewProps,
} from '../../src/web/features/plugins/OrgLibraryView';

const off: OrgLibraryItem = { id: 'off', name: 'Off release', version: '2.0.0', enabled: false, desktop: false };
const active: OrgLibraryItem = { ...off, id: 'active', name: 'Active pin', version: '1.0.0', enabled: true };

function render(overrides: Partial<OrgLibraryViewProps> = {}) {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(OrgLibraryView, {
      role: 'owner',
      orgName: 'Example',
      environment: 'cloud',
      tab: 'org',
      onTabChange: noop,
      state: 'ready',
      releases: [off, active],
      review: null,
      selected: off,
      archive: off,
      query: '',
      onQueryChange: noop,
      uploadContent: null,
      onReview: noop,
      onClose: noop,
      onConfirm: noop,
      onRetry: noop,
      onProvenance: noop,
      ...overrides,
    }),
  );
}

it('filters My plugins by exact active destination pins, not newer uploaded versions', () => {
  const markup = render({ tab: 'mine' });
  expect(markup).toContain('Active pin');
  expect(markup).not.toContain('Off release');
  expect(markup).not.toContain('Review cloud update');
});

it('searches release names without inventing missing metadata', () => {
  const markup = render({ query: 'OFF' });
  expect(markup).toContain('Off release');
  expect(markup).not.toContain('Active pin');
  expect(markup).not.toContain('Uploaded by');
  expect(markup).not.toContain('undefined');
  expect(markup).not.toContain('Acme');
});

it('keeps cloud members read only while allowing injected desktop activation', () => {
  const cloud = render({ role: 'member' });
  expect(cloud).not.toContain('Upload plugin');
  expect(cloud).not.toContain('Enable for Example cloud</button>');
  const desktop = render({ role: 'member', environment: 'desktop' });
  expect(desktop).toContain('Enable on this computer</button>');
  expect(desktop).not.toContain('Upload plugin');
  expect(render({ role: 'member', environment: 'desktop', canActivate: false })).not.toContain(
    'Enable on this computer</button>',
  );
});

it('renders confirmed tombstones without activation or update actions', () => {
  const markup = render({ releases: [{ ...active, removed: true, update: off }] });
  expect(markup).toContain('Removed from org library');
  expect(markup).not.toContain('Review cloud update</button>');
  expect(render({ tab: 'mine', releases: [{ ...active, removed: true }] })).toContain('No plugins enabled yet');
});

it('renders server incompatibility reasons and never offers activation while busy', () => {
  const markup = render({ releases: [{ ...off, desktop: true, reason: 'Server admission refused.' }] });
  expect(markup).toContain('Server admission refused.');
  expect(markup).toMatch(/<button[^>]*disabled[^>]*>Enable for Example cloud<\/button>/);
  expect(render({ busy: true })).toMatch(/<button[^>]*disabled[^>]*>Enable for Example cloud<\/button>/);
});

it('separates loading, failed, empty and filtered states', () => {
  expect(render({ state: 'loading' })).toContain('aria-busy="true"');
  expect(render({ state: 'error' })).toContain('Retry</button>');
  expect(render({ releases: [] })).toContain('No shared plugins yet');
  expect(render({ query: 'missing' })).toContain('No plugins match');
});

it('shows only calm sign-in guidance when signed out, even with stale org data and an open review', () => {
  const markup = render({
    state: 'signed-out',
    environment: 'desktop',
    orgName: 'Stale team',
    role: 'member',
    review: 'enable',
  });
  expect(markup).toContain('Sign in with Po to see the plugins your organization shares.');
  for (const copy of [
    'Stale team',
    'Shared with',
    'Your role:',
    'The library didn',
    'couldn',
    'Retry',
    'No shared plugins',
    'Active pin',
    'Search plugins',
    'role="dialog"',
    'Enable on this computer',
    'Upload plugin',
  ])
    expect(markup).not.toContain(copy);
});

it('shows exact-release review only to authorized storefront administrators', () => {
  const options = { embedded: true, scopeSwitch: 'Po Cloud · Example' };
  const member = render({ ...options, role: 'member' });
  expect(member).toContain('Example library');
  expect(member).toContain('Po Cloud · Example');
  expect(member).toContain('Desktop downloads are separate from local activation.');
  expect(member).not.toContain('Review 2.0.0');
  expect(member).not.toContain('Upload plugin');
  const admin = render({ ...options, role: 'admin' });
  expect(admin).toContain('Review 2.0.0');
  expect(admin).toContain('Upload plugin');
  expect(render({ ...options, releases: [{ ...off, desktop: true }] })).not.toContain('Review 2.0.0');
  expect(render({ ...options, canActivate: false })).not.toContain('Review 2.0.0');
  const local = render({ ...options, environment: 'desktop' });
  expect(local).toContain('Review 2.0.0 here');
  expect(local).not.toContain('Upload plugin');
});
