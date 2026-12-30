import type { GlobalSettingsPerson } from '@agimon-ai/po-config/config';

import type { ProfileMemoryStore } from '../profileMemoryStore/type';

export interface PersonPrincipal {
  readonly issuer: string;
  readonly subject: string;
}

export interface PersonProfile {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly objective: string;
  readonly aboutMe: string;
  /** Validated image data, never a remotely fetched URL. */
  readonly avatar?: string;
  readonly revision: number;
  /** `global` when name, role, objective and about me come from the person's Global settings. The avatar stays per host. */
  readonly source?: 'global';
}

/** Omitted fields are preserved atomically; an explicit null avatar clears it. */
export interface PersonProfileUpdate {
  readonly name?: string;
  readonly role?: string;
  readonly objective?: string;
  readonly aboutMe?: string;
  readonly avatar?: string | null;
  /** A precondition checked against the selected row, never a selector. */
  readonly expectedProfileId?: string;
  readonly expectedRevision: number;
}

/** Principals come from trusted host context, never API input. Undefined means the local owner. */
export interface PersonProfileService {
  read(principal?: PersonPrincipal): Promise<PersonProfile>;
  /** Internal lookup only. The requesting session must authorize the participant first. */
  findById(id: string, includeAvatar?: boolean): Promise<PersonProfile | undefined>;
  update(principal: PersonPrincipal | undefined, input: PersonProfileUpdate): Promise<PersonProfile>;
  setOwner(read: () => PersonPrincipal | undefined): () => void;
}

export interface PersonProfileOptions {
  readonly store: Pick<ProfileMemoryStore, 'ensurePerson' | 'findPerson' | 'updatePerson'>;
  /** Digest override for deterministic collision tests. */
  readonly digest?: (bucket: string) => Promise<string>;
  /** The `person` sections this host holds from members' granted Global settings. */
  readonly globalPeople?: () => Promise<readonly GlobalSettingsPerson[]>;
}
