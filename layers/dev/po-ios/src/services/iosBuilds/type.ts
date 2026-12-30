import type { PoApiContext, PoRegisteredFile } from '@agimon-ai/po-core/packageApi';

import type { IosBuildShareReply, IosBuildView } from '../../types/iosUi';
import type { IosInvocation } from '../iosInvocation';

export interface IosBuildRegistration {
  /** Relative to this host session's artifact root, never an absolute producer path. */
  artifactPath: string;
  name?: string;
}

export interface IosBuilds {
  readonly artifactDirectory: string;
  latest(): Promise<IosBuildView | undefined>;
  register(input: IosBuildRegistration): Promise<IosBuildView>;
  share(buildId: string): Promise<IosBuildShareReply>;
}

export interface IosBuildsOptions {
  readonly invocation: IosInvocation;
  readonly artifactDirectory: string;
  /** Host-selected owner. Never taken from a browser request or registration input. */
  sessionId: string;
  /** Existing durable session-owned storage, outside the producer-writable artifact tree. */
  registry: {
    read(): Promise<unknown>;
    write(value: unknown): Promise<void>;
  };
  /** Host binds openArtifact to this session's root. Revalidate on every open. */
  openArtifact(artifactPath: string): ReturnType<PoRegisteredFile['open']>;
  shareRegisteredFile?: PoApiContext['shareRegisteredFile'];
}

export interface RegisteredIosBuild extends IosBuildView {
  sessionId: string;
  identity: string;
}
