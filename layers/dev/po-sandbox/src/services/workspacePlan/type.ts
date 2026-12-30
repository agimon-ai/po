import type { SandboxPlanBroker } from '../containerEnvironment';

/** The user a workspace container runs as. */
export interface ContainerUser {
  readonly uid: number;
  readonly gid: number;
}

export type WorkspaceSeedFileName = 'presets.yaml' | 'domains.yaml' | 'config.yaml';

/** A host Po config file mounted read-only where the contained server reads it. */
export interface WorkspaceSeedFile {
  readonly name: WorkspaceSeedFileName;
  readonly hostPath: string;
}

export interface WorkspacePlanWorkspace {
  readonly id: string;
  /** The workspace root, mounted read-write at the same path. */
  readonly root: string;
}

export interface WorkspacePlanOptions {
  /** Labels every container this hub owns, so a restart adopts its own and nobody else's. */
  readonly hubId: string;
  readonly image: string;
  /** Published on host loopback and listened on inside, the same number on both sides. */
  readonly port: number;
  /** The host Po home. Never mounted, nor any folder that holds it. */
  readonly poHome: string;
  /** `P`: the real path of `<poHome>/sandboxes/<key>`, mounted read-write at the same path. */
  readonly sandboxDirectory: string;
  /** Canonical outer agent directory, never mounted as a whole. */
  readonly agentDirectory: string;
  /** Canonical, non-symlink outer host shelf, mounted read-write on its own. */
  readonly hostArtifactsDirectory: string;
  /** Only host files that exist: the engine would create a folder for a missing source. */
  readonly seedFiles: readonly WorkspaceSeedFile[];
  /** Host path of the per-container auth token file, kept outside `P`. */
  readonly tokenFile: string;
  /** Always set: the host user on Linux, `1000:1000` where the engine runs in a virtual machine. */
  readonly user: ContainerUser;
  /** Optional host-side credential broker projected into container mounts and environment. */
  readonly broker?: SandboxPlanBroker;
  /** Host environment filtered through containerEnvironment when broker mediation is active. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
}
