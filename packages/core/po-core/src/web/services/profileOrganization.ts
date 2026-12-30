import type { ProfileOrganizationView } from '../../schemas/httpApiContracts';

export interface ProfileOrganizationQuery {
  readonly name: string;
  readonly origin: 'personal' | 'repository' | 'plugin';
  readonly sourceId: string;
  readonly workspaceId?: string;
}

export type ProfileOrganizationReadResult =
  | { readonly status: 'ready'; readonly data: ProfileOrganizationView }
  | { readonly status: 'unsupported' }
  | { readonly status: 'error' };

/** Reads the host-authorized bot organization projection for one profile through an owner-bound transport. */
export async function readProfileOrganization(
  request: (input: string, init?: RequestInit) => Promise<Response>,
  query: ProfileOrganizationQuery,
  signal?: AbortSignal,
): Promise<ProfileOrganizationReadResult> {
  const params = new URLSearchParams({
    name: query.name,
    origin: query.origin,
    sourceId: query.sourceId,
    ...(query.workspaceId === undefined ? {} : { workspace: query.workspaceId }),
  });
  const response = await request(`/api/profile-organization?${params.toString()}`, { signal });
  if (response.status === 501) return { status: 'unsupported' };
  if (!response.ok) return { status: 'error' };
  const data = (await response.json()) as ProfileOrganizationView;
  return { status: 'ready', data };
}
