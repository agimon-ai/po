export interface WorkflowArtifactStorage {
  rootForSession(
    sessionId: string,
    environment?: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
  registerWorkflowVisibility(policy: (relativePath: string, kind: 'file' | 'directory') => boolean): () => void;
}

/** A registry home known to the workflow store, and the session that owns it. */
export interface WorkflowRunLocation {
  homeDir: string;
  ownerSessionId?: string;
}
