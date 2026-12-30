import { describe, expect, it } from 'vitest';

import { resolveOrgChartDestination, type OrganizationBinding } from '../../src/web/lib/orgChartDestination';

const member: OrganizationBinding = {
  host: 'paired',
  session: 's',
  workspace: 'build',
  review: 'build',
  profile: { pageId: 'paired/profiles', item: 'member/one', workspace: 'paired/scope' },
};

describe('resolveOrgChartDestination', () => {
  it('keeps host-local chart state separate from profile scope', () => {
    const chart = {
      host: 'paired',
      session: 's',
      workspace: 'build',
      review: 'build',
      view: 'canvas' as const,
      expanded: ['a', 'b'],
    };
    expect(resolveOrgChartDestination(chart, [member])).toEqual({
      kind: 'resolved',
      pageId: 'paired/profiles',
      search: { item: 'member/one', workspace: 'paired/scope', tab: 'organization', chart },
    });
  });

  it('does not substitute a workspace for a missing or conflicting target', () => {
    for (const target of [{ session: 'missing' }, { host: 'other' }, { review: 'missing' }, { workspace: 'other' }]) {
      expect(resolveOrgChartDestination({ workspace: 'build', ...target }, [member]).kind).toBe('unavailable');
    }
    expect(resolveOrgChartDestination({}, []).kind).toBe('unavailable');
  });

  it('requires a unique host even when local IDs and profile keys collide', () => {
    const rows = [member, { ...member, host: 'local' }];
    expect(resolveOrgChartDestination({ session: 's' }, rows).kind).toBe('chooser');
    expect(resolveOrgChartDestination({ host: 'paired', session: 's' }, rows).kind).toBe('resolved');
  });

  it('deduplicates exact routes but distinguishes scopes and resolves reviews only through their coordinator', () => {
    const peer = { ...member, session: 'other', review: undefined };
    expect(resolveOrgChartDestination({ workspace: 'build' }, [member, peer]).kind).toBe('resolved');
    const rows = [member, { ...peer, profile: { ...member.profile, workspace: 'another' } }];
    expect(resolveOrgChartDestination({ workspace: 'build' }, rows).kind).toBe('chooser');
    expect(resolveOrgChartDestination({ review: 'build' }, rows).kind).toBe('resolved');
    expect(resolveOrgChartDestination({ review: 'build' }, [peer]).kind).toBe('unavailable');
  });

  it('pins a uniquely matched Home session without inventing a workspace', () => {
    const home = { host: 'local', session: 'home', profile: { pageId: 'profiles', item: 'exact' } };
    expect(resolveOrgChartDestination({ session: 'home', view: 'list' }, [home])).toEqual({
      kind: 'resolved',
      pageId: 'profiles',
      search: { item: 'exact', tab: 'organization', chart: { host: 'local', session: 'home', view: 'list' } },
    });
  });
});
