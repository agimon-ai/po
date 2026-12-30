export interface ContainerEngineResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one non-interactive `docker` command. Rejects only when the command cannot run at all. */
export interface ContainerEngine {
  run(args: readonly string[], signal?: AbortSignal): Promise<ContainerEngineResult>;
}

export type ContainerEngineAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: string };
