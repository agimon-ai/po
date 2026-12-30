import type { FileSystem } from '@agimon-ai/po-core/platform';

export interface ComputerUseArtifactStorage {
  rootForSession(
    sessionId: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
}

export interface ComputerUseArtifactBinding {
  fs: FileSystem;
  storage: ComputerUseArtifactStorage;
  signal: AbortSignal;
}

/** A finished native recording, read back through the grant-bound host store in bounded ranges. */
export interface ComputerUseRecordingSource {
  readonly artifactId: string;
  readonly sizeBytes: number;
  /** Window image order, for trace window files. */
  readonly sequence?: number;
  read(range: string): Promise<Response>;
}
