/** Hosted references are metadata only. No secret value, member identity or arbitrary delivery channel is accepted. */
export interface CloudCredentialReference {
  alias: string;
  owner: 'org' | 'member';
  namespace: string;
  key: string;
  revision: number;
  updatedAt: number;
  /** Opaque incarnation token. Delete and recreate never revives a previous reference. */
  version: string;
  purpose: string;
  allowedOrigins: string[];
}
export interface CloudCredentialOption {
  version: string;
  owner: 'org' | 'member';
  namespace: string;
  key: string;
  revision: number;
  updatedAt: number;
}
export interface CloudCredentialsSnapshot {
  revision: number;
  references: CloudCredentialReference[];
  entries: CloudCredentialOption[];
}
export type CloudCredentialRequest = {
  purpose: 'browser';
  origin: string;
  signal?: AbortSignal;
  /** Exact host tool-invocation signal, retained separately from cancellation composites. */
  operationSignal?: AbortSignal;
};
export interface CloudCredentials {
  readonly allowedOrigins: readonly string[];
  resolve(name: string, request: CloudCredentialRequest): Promise<string>;
}
