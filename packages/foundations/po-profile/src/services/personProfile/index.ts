import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { PersonProfileConflictError } from '../../dataTypes/personProfileErrors';
import type { PersonPrincipal, PersonProfile, PersonProfileOptions, PersonProfileService } from './type';

export const PERSON_PROFILE_SERVICE = 'po/person-profile';

/** The text fields Global settings may carry, with the same limits a host save enforces. */
const GLOBAL_FIELDS = [
  ['name', 80],
  ['role', 120],
  ['objective', 240],
  ['aboutMe', 400],
] as const;

async function bucketDigest(bucket: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bucket));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createPersonProfile(options: PersonProfileOptions): PersonProfileService {
  let owner: (() => PersonPrincipal | undefined) | undefined;
  const bucketFor = async (principal: PersonPrincipal | undefined): Promise<string> => {
    const named = owner?.();
    if (principal && (!principal.issuer || !principal.subject)) throw new Error('Invalid person principal');
    return !principal || (principal.issuer === named?.issuer && principal.subject === named.subject)
      ? 'owner'
      : bucketDigest(JSON.stringify([principal.issuer, principal.subject]));
  };
  const ensure = async (bucket: string) =>
    options.store.ensurePerson(
      bucket,
      options.digest ? await options.digest(bucket) : bucket === 'owner' ? await bucketDigest(bucket) : bucket,
    );
  /** The person's Global `person` section, matched by issuer and subject. An unsigned owner has none. */
  const globalFor = async (bucket: string) => {
    for (const { binding, person } of (await options.globalPeople?.()) ?? []) {
      if (binding.issuer && binding.subject && (await bucketFor(binding)) === bucket) return person;
    }
    return undefined;
  };
  /** Global values replace the host's text fields whole; the avatar and revision stay the host's. */
  const withGlobal = async (bucket: string, profile: PersonProfile): Promise<PersonProfile> => {
    const person = await globalFor(bucket);
    if (!person) return profile;
    const text = Object.fromEntries(GLOBAL_FIELDS.map(([field, max]) => [field, (person[field] ?? '').slice(0, max)]));
    return { ...profile, ...text, source: 'global' };
  };
  return {
    async read(principal) {
      const bucket = await bucketFor(principal);
      return withGlobal(bucket, await ensure(bucket));
    },
    async findById(id, includeAvatar) {
      const found = await options.store.findPerson(id, includeAvatar);
      if (!found) return undefined;
      const { bucket, ...profile } = found;
      return withGlobal(bucket, profile);
    },
    async update(principal, input) {
      // Capture the resolved bucket before asynchronous work, even if ownership changes meanwhile.
      const bucket = await bucketFor(principal);
      await ensure(bucket);
      if (GLOBAL_FIELDS.some(([field]) => input[field] !== undefined) && (await globalFor(bucket)))
        throw new PersonProfileConflictError({
          message: 'Your profile comes from Global settings. Edit it on your account site.',
        });
      return withGlobal(bucket, await options.store.updatePerson(bucket, input));
    },
    setOwner(read) {
      owner = read;
      return () => {
        if (owner === read) owner = undefined;
      };
    },
  };
}

/**
 * Durable person identities. The host binds one; a host that keeps people elsewhere, like a Cloud session
 * reading its owner, binds its own first. Consumers follow it because the provider may come and go.
 */
export const PERSON_PROFILE_CONTRACT = defineServiceContract<PersonProfileService>()(PERSON_PROFILE_SERVICE, {
  scope: 'host',
  description: 'Reads and updates durable person profiles (name, avatar, revision) for verified principals.',
});
