import type { ArtifactWorkflowVisibility } from '../../types/artifacts';
import type { ArtifactFilesCapability } from '../artifactFiles';
import type { ArtifactReader } from '../artifactFiles/reader';
import type { ArtifactLinks } from '../artifactLinks/type';

export interface ArtifactListDemand {
  /** Registered by the activity. No listing until the first authorized viewer. */
  follow(sessionId: string, changed: (viewed: boolean) => void): () => void;
  /** Held by a channel while viewed. An inactive session needs a durable seed instead. */
  acquire(sessionId: string): { live: boolean; release(): void };
}

export interface ArtifactStorage {
  readonly reader?: ArtifactReader;
  readonly listDemand?: ArtifactListDemand;
  /** The host's `po/fs`. A host without a local disk keeps its artifact folders there; Node reads its disk instead. */
  readonly fs?: ArtifactFilesCapability;
  rootForSession(
    sessionId: string,
    environment?: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
  sessions(environment?: Readonly<Record<string, string | undefined>>): Promise<readonly string[]>;
  registerWorkflowVisibility(policy: ArtifactWorkflowVisibility): () => void;
  workflowVisible: ArtifactWorkflowVisibility;
  /** Monotonic revision bumped whenever a workflow visibility policy is registered or disposed. */
  workflowPolicyRevision?: () => number;
  /** Tell an open Artifacts list that a writer outside the agent's tool calls changed the session's folder. */
  notifyChanged(sessionId: string): void;
  /** Run `listener` on each `notifyChanged(sessionId)`; returns the unsubscribe. */
  onChanged(sessionId: string, listener: () => void): () => void;
  /** Present where the host lists its sessions: the children whose artifacts a parent session may read. */
  readonly linked?: ArtifactLinks;
}
