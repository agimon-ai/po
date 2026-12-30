/** Session admission owns the tenant scope and pins this mapping atomically, never via a workspace file. */
export interface ManagedArtifactAdmission {
  readonly publishExclusive: (mapping: {
    readonly sessionId: string;
    readonly virtualRoot: string;
    readonly root: string;
  }) => Promise<boolean>;
}
