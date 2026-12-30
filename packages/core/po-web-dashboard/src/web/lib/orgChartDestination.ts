import type { OrgChartSelection } from './orgChartModel';

export interface OrganizationChartSearch extends OrgChartSelection {
  expanded?: string[];
}

/** One visible Organization member, using host-local chart IDs. Supply only current
 * authorized bindings, including stopped members. Never derive item from display text. */
export interface OrganizationBinding {
  host: string;
  session: string;
  workspace?: string;
  /** Only the assigned coordinator of an accessible review carries its workspace ID. */
  review?: string;
  /** Exact applied profile route, with host-qualified page and scope where required. */
  profile: { pageId: string; item: string; workspace?: string };
}

export type OrganizationResolution =
  | { kind: 'unavailable' | 'chooser' }
  | {
      kind: 'resolved';
      pageId: string;
      search: { item: string; tab: 'organization'; workspace?: string; chart: OrganizationChartSearch };
    };

export function resolveOrgChartDestination(
  chart: OrganizationChartSearch,
  bindings: readonly OrganizationBinding[],
): OrganizationResolution {
  const matches = bindings.filter(
    ({ host, workspace, session, review, profile }) =>
      host &&
      session &&
      profile.pageId &&
      profile.item &&
      (chart.host === undefined || chart.host === host) &&
      (chart.workspace === undefined || chart.workspace === workspace) &&
      (chart.session === undefined || chart.session === session) &&
      (chart.review === undefined || (chart.review === review && review === workspace)),
  );
  const first = matches[0];
  if (!first) return { kind: 'unavailable' };
  const { host, profile } = first;
  if (
    matches.some(
      (row) =>
        row.host !== host ||
        row.profile.pageId !== profile.pageId ||
        row.profile.item !== profile.item ||
        row.profile.workspace !== profile.workspace,
    )
  ) {
    return { kind: 'chooser' };
  }
  const { pageId, item, workspace } = profile;
  return {
    kind: 'resolved',
    pageId,
    search: { item, tab: 'organization', ...(workspace === undefined ? {} : { workspace }), chart: { ...chart, host } },
  };
}
