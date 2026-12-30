import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { PersonProfile, PersonProfileUpdate } from '../personProfile/type';

/** A legacy string selects a profile verbatim; user entries require an explicit selector. */
export type ProfileMemorySelector = string | { readonly scope: 'user'; readonly key: string };

export type ProfileMemoryOrigin = 'manual' | 'extracted';

export interface ProfileMemoryEntry {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly revision: number;
  readonly origin: ProfileMemoryOrigin;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A search hit carries a bounded excerpt instead of the whole body. */
export interface ProfileMemoryHit {
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly revision: number;
  readonly origin: ProfileMemoryOrigin;
  readonly updatedAt: number;
}

export interface ProfileMemoryPage {
  readonly entries: readonly ProfileMemoryHit[];
  /** Opaque; absent on the last page. */
  readonly nextCursor?: string;
}

export interface ProfileMemoryWrite {
  readonly title: string;
  readonly body: string;
  /** Omit to create. */
  readonly id?: string;
  readonly expectedRevision?: number;
}

export interface ProfileMemorySourceState {
  readonly cursor: string;
  readonly lastRunAt: number;
  readonly suppressed: boolean;
}

export interface ProfileMemoryExtractionCommit {
  readonly sourceKey: string;
  /** Epoch and cursor read before the model call; the commit is dropped if either moved. */
  readonly expectedEpoch: number;
  readonly expectedCursor: string;
  readonly nextCursor: string;
  readonly entry?: { readonly title: string; readonly body: string };
}

/** Keys are never normalized. Extraction state and commits remain profile-only. */
/** Private host binding. The host owns durable consent and aborts the stable grant on withdrawal. */
export interface HostedMemoryAuthority {
  readonly orgId: string;
  readonly personKey: string;
  readonly incarnation: number;
  grant(profile: string): AbortSignal | undefined;
  owner(profile: string): boolean;
  revoke(profile: string): Promise<void>;
}
export interface ProfileMemoryStore {
  readonly hosted?: {
    grant(profile: string): AbortSignal | undefined;
    enabled(profile: string): boolean;
    exportPage(profile: string, cursor?: string): Promise<{ entries: ProfileMemoryEntry[]; nextCursor?: string }>;
    revoke(profile: string): Promise<void>;
    erase(profile: string): Promise<void>;
  };
  search(profile: ProfileMemorySelector, query: string, limit?: number): Promise<ProfileMemoryHit[]>;
  list(profile: ProfileMemorySelector, options?: { cursor?: string; limit?: number }): Promise<ProfileMemoryPage>;
  read(profile: ProfileMemorySelector, id: string): Promise<ProfileMemoryEntry | undefined>;
  write(profile: ProfileMemorySelector, input: ProfileMemoryWrite): Promise<ProfileMemoryEntry>;
  forget(profile: ProfileMemorySelector, id: string, expectedRevision: number): Promise<void>;
  epoch(profile: string): Promise<number>;
  readSource(profile: string, sourceKey: string): Promise<ProfileMemorySourceState | undefined>;
  /** Records a first sighting. Returns false when the source already exists. */
  initSource(profile: string, sourceKey: string, cursor: string): Promise<boolean>;
  /** Returns false (and writes nothing) when the epoch or cursor moved, or the source is suppressed. */
  commitExtraction(profile: string, commit: ProfileMemoryExtractionCommit): Promise<boolean>;
  ensurePerson(bucket: string, digest: string): Promise<PersonProfile>;
  /** `bucket` names whose row this is, for the person service only; never return it to callers. */
  findPerson(id: string, includeAvatar?: boolean): Promise<(PersonProfile & { readonly bucket: string }) | undefined>;
  updatePerson(bucket: string, input: PersonProfileUpdate): Promise<PersonProfile>;
  close(): Promise<void>;
}

export interface ProfileMemoryStoreOptions {
  readonly authority?: HostedMemoryAuthority;
  readonly database: ScopedPoDbNamespace;
  readonly now?: () => number;
  readonly id?: () => string;
}
