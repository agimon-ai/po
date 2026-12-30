import type { ObjectiveKey, ObjectiveOwnerType } from './type';

const PREFIX = 'book:';
const OWNER_TYPES: readonly ObjectiveOwnerType[] = ['organization', 'workspace', 'position'];

/** Marks an objective copied from the assistant's profile, which stays its source. */
export const PROFILE_APPROVAL = 'profile';

/** The one organization a host has. */
export const ORGANIZATION_ID = 'org';

/**
 * A full key as text, for task links, wakes and gaps that already store one string. A bare ID never starts with this
 * prefix by accident: it keeps meaning the assistant's own profile objective.
 */
export const objectiveReference = ({ ownerType, ownerId, objectiveId }: ObjectiveKey): string =>
  PREFIX + [ownerType, ownerId, objectiveId].map(encodeURIComponent).join('/');

export function parseObjectiveReference(text: string): ObjectiveKey | undefined {
  if (!text.startsWith(PREFIX)) return undefined;
  const parts = text.slice(PREFIX.length).split('/');
  if (parts.length !== 3) return undefined;
  try {
    const [type, ownerId, objectiveId] = parts.map(decodeURIComponent) as [string, string, string];
    const ownerType = OWNER_TYPES.find((candidate) => candidate === type);
    return ownerType && ownerId && objectiveId ? { ownerType, ownerId, objectiveId } : undefined;
  } catch {
    return undefined;
  }
}
