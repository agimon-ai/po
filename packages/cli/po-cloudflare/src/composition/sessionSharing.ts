import {
  parsePoSessionStarter,
  type PoSessionStarter,
  type SessionAccessLevel,
  type SessionShare,
} from '@agimon-ai/po-core/packageApi';
import { createSessionAccess, parseSessionShare } from '@agimon-ai/po-session/access';

export const SESSION_SHARING = 'session-sharing-v1';
export type ShareMember = Required<PoSessionStarter>;
export type SessionSharing = { owner: ShareMember; grants: (ShareMember & { level: 'view' | 'interact' })[] };

function scoped(value: unknown, owner: ShareMember) {
  const person = parsePoSessionStarter(value);
  return person?.issuer === owner.issuer && person.org === owner.org && person.incarnation !== undefined;
}

/** No implicit shares existed in the directory. Only carry forward fully scoped named grants. */
export function migrateSessionSharing(
  starter: unknown,
  stored: SessionSharing | undefined,
): SessionSharing | undefined {
  const owner = parsePoSessionStarter(starter);
  if (!owner?.incarnation || !owner.org) return undefined;
  const verified = { ...owner, org: owner.org, incarnation: owner.incarnation };
  if (stored === undefined) return { owner: verified, grants: [] };
  if (
    !scoped(stored?.owner, verified) ||
    stored.owner.subject !== owner.subject ||
    stored.owner.incarnation !== owner.incarnation ||
    !Array.isArray(stored.grants)
  )
    return undefined;
  return {
    owner: verified,
    grants: stored.grants.filter(
      (grant) =>
        scoped(grant, verified) &&
        grant.subject !== owner.subject &&
        (grant.level === 'view' || grant.level === 'interact') &&
        stored.grants.filter((other) => other?.subject === grant.subject).length === 1,
    ),
  };
}

export function namedShare(record: SessionSharing): SessionShare {
  return {
    visibility: 'private',
    view: record.grants.filter((g) => g.level === 'view').map((g) => g.subject),
    interact: record.grants.filter((g) => g.level === 'interact').map((g) => g.subject),
  };
}

export async function replaceSessionSharing(
  owner: ShareMember,
  value: unknown,
  member: (subject: string) => Promise<number | undefined>,
): Promise<SessionSharing | undefined> {
  const share = parseSessionShare(value);
  if (share?.visibility !== 'private') return undefined;
  const grants: SessionSharing['grants'] = [];
  for (const subject of new Set([...(share.view ?? []), ...share.interact])) {
    const incarnation = await member(subject);
    if (!incarnation || !Number.isSafeInteger(incarnation) || incarnation < 1 || subject === owner.subject)
      return undefined;
    grants.push({ ...owner, subject, incarnation, level: share.interact.includes(subject) ? 'interact' : 'view' });
  }
  return { owner, grants };
}

export function sharingAccess(record: SessionSharing, actor: ShareMember) {
  const { owner, grants } = record;
  return createSessionAccess({
    teamMode: () => true,
    starter: () => owner,
    share: () => namedShare(record),
    member: (person) =>
      person.issuer === actor.issuer &&
      person.subject === actor.subject &&
      person.org === actor.org &&
      scoped(actor, owner) &&
      (owner.subject === actor.subject
        ? owner.incarnation === actor.incarnation
        : grants.some((g) => g.subject === actor.subject && g.incarnation === actor.incarnation)),
  });
}

/** Named chat grants never authorize microphone, transcription or Voice control. */
export function ownsSessionVoice(access: { level: SessionAccessLevel; current(): boolean }): boolean {
  return access.level === 'own' && access.current();
}
