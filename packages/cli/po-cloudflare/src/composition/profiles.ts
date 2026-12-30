import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE } from '@agimon-ai/po-core/profileIdentity';
import type { HumanActor } from '@agimon-ai/po-core/serverPlugin';
import type { MemberProfilePersona, ProfileTenancy } from '@agimon-ai/po-profile';
import { spacePersonKey } from 'virtual:po-worker-bindings';

import { DO_HOME, type DoFileStorage } from './doFileSystem';
// Agent profiles on the edge: each org's shared profiles and each member's private ones, in the owner object's own
// storage. po-profile reads and writes them as profile homes; this decides where those homes live and who reaches them.
import { durableObjectPath } from './durableObjectPath';
import { r2Id } from './r2Keys';
import { type StorageLayout, verifiedStorageIssuers } from './storageLayout';
import { StoragePurge } from './storagePurge';

const ORGS_ROOT = `${DO_HOME}/.po/profile-orgs`;
const PEOPLE_ROOT = `${DO_HOME}/.po/profile-people`;

/** Mirror the hosted artifact prefix in the owner filesystem. */
export function memberProfilePrefix(org: string, key: string): string {
  const match = /^v2\.([A-Za-z0-9_-]+)\.([1-9][0-9]*)$/.exec(key);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('Invalid member home');
  return 'v2/orgs/' + r2Id(org) + '/members/' + r2Id(match[1]!) + '/incarnations/' + match[2] + '/profiles/';
}

/** Select the incarnation at physical dispatch, after ledger and file queue waits. */
export function guardMemberProfiles(
  storage: DoFileStorage,
  org: string,
  guardedOrg: R2Bucket,
  retired: (subject: string, incarnation: number) => boolean,
): R2Bucket {
  const prefix = 'v2/orgs/' + r2Id(org) + '/members/';
  function bucket(key: string) {
    if (!key.startsWith(prefix)) return guardedOrg;
    const match = /^([A-Za-z0-9_-]{1,128})\/incarnations\/([1-9][0-9]*)\//.exec(key.slice(prefix.length));
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('Invalid member home');
    const subject = match[1]!;
    const incarnation = Number(match[2]);
    return new StoragePurge(storage, JSON.stringify(['member', org, subject, incarnation]), () =>
      retired(subject, incarnation),
    ).guard('PO_ARTIFACTS', guardedOrg);
  }
  return {
    ...guardedOrg,
    put: (async (...args: Parameters<R2Bucket['put']>) => bucket(args[0]).put(...args)) as R2Bucket['put'],
    delete: async (keys) => {
      for (const key of typeof keys === 'string' ? [keys] : keys) await bucket(key).delete(key);
    },
    createMultipartUpload: async (key, options) => bucket(key).createMultipartUpload(key, options),
    resumeMultipartUpload: (key, id) => bucket(key).resumeMultipartUpload(key, id),
  };
}

function memberProfileHome(org: string, key: string, layout: StorageLayout) {
  if (layout === 'v2') return DO_HOME + '/.po/' + memberProfilePrefix(org, key).slice(0, -1);
  if (layout !== 'v1' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(key)) throw new Error('Invalid member home');
  return durableObjectPath.join(PEOPLE_ROOT, r2Id(org), key);
}

const ORG_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const EDIT_ROLES = new Set(['owner', 'admin']);
const ROLES = new Set([...EDIT_ROLES, 'member']);
// ponytail: private personas have no revisions, so every dispatch rereads the persona under this one version.
// Upgrade path: version member personas when private profiles get revisions like org ones.
const MEMBER_PERSONA_VERSION = 1;

/**
 * `po/profile-tenancy`: a current member of the person's org, signed in at this host's issuer, gets the org's profiles,
 * which owners and admins edit, and a private folder of their own within that org. `role` is asked on every call, so
 * someone who leaves loses both at once (their private profiles stay stored, frozen); a failed lookup answers nothing.
 * Nobody gets the host's own.
 */
export function profileTenancy(
  issuer: string,
  role: (subject: string, org: string) => Promise<string | null | undefined>,
  memberKey: (person: NonNullable<Parameters<ProfileTenancy['folders']>[0]>) => Promise<string> = spacePersonKey,
  layout: StorageLayout = 'v1',
): ProfileTenancy {
  const orgFolder = async (person: Parameters<ProfileTenancy['folders']>[0]) => {
    if (!person?.org || !ORG_ID.test(person.org)) return undefined;
    try {
      verifiedStorageIssuers(layout, issuer, person.issuer);
    } catch {
      return undefined;
    }
    const roles = (await role(person.subject, person.org).catch(() => undefined))?.split(',') ?? [];
    if (!roles.some((part) => ROLES.has(part))) return undefined;
    return {
      home: durableObjectPath.join(ORGS_ROOT, person.org),
      editable: roles.some((part) => EDIT_ROLES.has(part)),
    };
  };
  return {
    async orgHome(person) {
      return (await orgFolder(person))?.home;
    },
    async folders(person) {
      const org = await orgFolder(person);
      if (!org || !person?.org) return undefined;
      try {
        const key = await memberKey(person);
        if (
          layout === 'v2' &&
          (!Number.isSafeInteger(person.incarnation) || key !== 'v2.' + person.subject + '.' + person.incarnation)
        )
          return undefined;
        return { member: memberProfileHome(person.org, key, layout), org };
      } catch {
        return undefined;
      }
    },
  };
}

/** Delete just one retired membership, never the org or a rejoined person's home. */
export function retireMemberHome(sql: SqlStorage, org: string, key: string, layout: StorageLayout = 'v1') {
  const home = memberProfileHome(org, key, layout);
  const member = org + ':' + key;
  sql.exec('DELETE FROM member_vault_entries WHERE member = ?', member);
  sql.exec("DELETE FROM vault_deleted WHERE json_extract(address, '$[1]') = ?", member);
  sql.exec("DELETE FROM vault_leases WHERE json_extract(address, '$[1]') = ?", member);
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_credentials'").toArray().length)
    sql.exec('DELETE FROM profile_credentials WHERE org = ? AND member = ?', org, member);
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='po_fs_entries'").toArray().length) {
    sql.exec('DELETE FROM po_fs_entries WHERE path = ? OR (path > ? AND path < ?)', home, home + '/', home + '0');
  }
}

export interface MemberProfilePromptOptions {
  readonly profile: string;
  /** The session's recorded starter. Nobody else's turn ever reads the persona, admins included. */
  readonly starter: string | undefined;
  /** The owner rechecks the actor against the directory row on every read. */
  readonly read: (actor: {
    issuer: string;
    subject: string;
  }) => Promise<{ persona: MemberProfilePersona } | { error: string }>;
  /** True once the session is purged or fenced. */
  readonly fenced: () => boolean;
  readonly runtime: () => Pick<HeadlessSessionHost['runtime'], 'lane' | 'appendCustomEntry'> | undefined;
}

/** A private-profile session's request-only persona, read fresh for each dispatch and shown once per lane. */
export function memberProfilePrompt({ profile, starter, read, fenced, runtime: current }: MemberProfilePromptOptions) {
  let shownLane: unknown;
  return async (actors: readonly HumanActor[], context: { abortSignal?: AbortSignal }) => {
    const unavailable = `Profile '${profile}' is not available for this session.`;
    const personas = await Promise.all(
      actors.map(async (actor) => {
        if (actor.kind !== 'member' || !starter || actor.subject !== starter) throw new Error(unavailable);
        const result = await read({ issuer: actor.issuer, subject: actor.subject });
        if (!('persona' in result) || result.persona.ref.id !== profile) throw new Error(unavailable);
        return result.persona;
      }),
    );
    const persona = personas[0];
    if (fenced() || !persona) throw new Error(unavailable);
    context.abortSignal?.throwIfAborted();
    const runtime = current();
    if (!runtime) throw new Error(unavailable);
    if (shownLane !== runtime.lane.id) {
      const { name, icon } = persona.identity ?? {};
      await runtime.appendCustomEntry(PO_PROFILE_IDENTITY_ENTRY_TYPE, {
        profile: persona.ref.id,
        ...(name === undefined ? {} : { name }),
        ...(icon === undefined ? {} : { icon }),
      });
      shownLane = runtime.lane.id;
    }
    return { version: MEMBER_PERSONA_VERSION, content: persona.personaPrompt };
  };
}
