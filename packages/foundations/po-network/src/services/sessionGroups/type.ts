import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

export interface SessionCommunicationGroup {
  readonly id: string;
  readonly ownerAuthority: string;
  readonly revision: number;
  readonly members: readonly string[];
}

export interface SessionGroupMutation {
  readonly groupId: string;
  readonly authority: string;
  readonly expectedRevision: number;
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
}

/** The host owns the migrated connection. */
export interface SessionGroupStoreOptions {
  readonly connection: ScopedPoDbNamespace;
  readonly authorizeManagement?: (authority: string, group: SessionCommunicationGroup) => boolean;
  readonly validateEnrollment?: (groupId: string, memberReference: string) => boolean;
}

export interface SessionGroupStore {
  create(groupId: string, ownerAuthority: string, members: readonly string[]): Promise<SessionCommunicationGroup>;
  mutate(mutation: SessionGroupMutation): Promise<SessionCommunicationGroup>;
  get(groupId: string): Promise<SessionCommunicationGroup | undefined>;
  groupsFor(memberReference: string): Promise<readonly SessionCommunicationGroup[]>;
  canMessage(groupId: string, sourceReference: string, targetReference: string): Promise<boolean>;
  close(): Promise<void>;
}
