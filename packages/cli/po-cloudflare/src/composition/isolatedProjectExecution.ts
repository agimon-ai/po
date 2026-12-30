// Policy only. Never route these jobs to the session Computer.
export const PROJECT_EXECUTION_CONTRACT = Object.freeze({
  operations: Object.freeze(['story-render', 'typescript-check', 'lint-plugin', 'sandbox-check'] as const),
  isolation: 'disposable-per-job',
  egress: 'deny',
  inheritedCredentials: false,
  internalBindings: false,
  limits: Object.freeze({
    cpuMs: 10000,
    memoryBytes: 256 * 1024 ** 2,
    diskBytes: 512 * 1024 ** 2,
    outputBytes: 1024 ** 2,
    wallMs: 30000,
  }),
});

export interface ProjectJob {
  readonly jobId: string;
  readonly operation: (typeof PROJECT_EXECUTION_CONTRACT.operations)[number];
  readonly workspaceId: string;
  readonly snapshotSha256: string;
  readonly revision: string;
}

export interface ProjectExecution {
  submit(job: ProjectJob): Promise<void>;
  cancel(job: ProjectJob): Promise<void>;
}
