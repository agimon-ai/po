import type { ProcessIdentityDeps, ProcessSignal } from '../processIdentity/type';
import type { SandboxStorageDeps } from '../sandboxStorage/type';

/** The record of one running native sandbox, kept so a later hub can adopt or stop it. */
export interface SandboxProcessRecord {
  readonly version: 1;
  readonly provider: string;
  readonly workspaceId: string;
  readonly hubId: string;
  readonly instanceMarker: string;
  readonly pid: number;
  readonly startTime: string;
  readonly commandSha256: string;
  readonly port: number;
  readonly socketDir?: string;
  readonly profileSha256: string;
  readonly runtimeVersion: string;
}

/** What the current hub would start now; a record is adopted only when it matches. */
export interface SandboxExpectation {
  readonly profileSha256: string;
  readonly runtimeVersion: string;
  readonly token: string;
}

export interface SandboxProcessStateDeps {
  readonly storage: SandboxStorageDeps;
  readonly identity: ProcessIdentityDeps;
  signalProcessGroup(pid: number, signal: ProcessSignal): boolean;
  signalPid(pid: number, signal: ProcessSignal | 0): boolean;
  verifyOwnedSocketDir(dir: string): Promise<boolean>;
  removeShortSocketDir(dir: string): Promise<void>;
  /** Status of `GET http://127.0.0.1:<port><path>`, with the token only when given. Never throws. */
  probe(port: number, path: string, token?: string): Promise<number | undefined>;
  sha256(text: string): Promise<string>;
}
