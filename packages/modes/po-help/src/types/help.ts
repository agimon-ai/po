import type { Effect } from 'effect';

import type { PoHelpActivation, PoHelpContribution, PoHelpDiagnostic, PoHelpSkill } from '../schemas/helpService';

export interface HelpPackageIdentity {
  source: string;
  version: string;
  packageRoot: string;
  modulePath: string;
}

export type HelpIndexLocation = 'local' | 'cache' | 'remote';

export interface ResolvedHelpIndex {
  identity: HelpPackageIdentity;
  location: HelpIndexLocation;
  filePath: string;
  referenceBase: string;
  byteLength: number;
  digest: string;
}

export interface HelpIndexResolver {
  resolveEffect?(contribution: PoHelpContribution, signal: AbortSignal): Effect.Effect<ResolvedHelpIndex, Error>;
  resolve(contribution: PoHelpContribution, signal: AbortSignal): Promise<ResolvedHelpIndex>;
}

export interface HelpSkillMaterializer {
  materializeEffect?(
    contribution: PoHelpContribution,
    index: ResolvedHelpIndex,
    signal: AbortSignal,
  ): Effect.Effect<readonly PoHelpSkill[], Error>;
  materialize(
    contribution: PoHelpContribution,
    index: ResolvedHelpIndex,
    signal: AbortSignal,
  ): Promise<readonly PoHelpSkill[]>;
}

export interface HelpRuntimeState {
  activation: PoHelpActivation;
  skills: readonly PoHelpSkill[];
  diagnostics: readonly PoHelpDiagnostic[];
}

export interface HelpSnapshotPublisher {
  publish(snapshot: HelpRuntimeState): unknown;
}

export interface HelpActivationDependencies {
  resolver: HelpIndexResolver;
  materializer: HelpSkillMaterializer;
  publisher: HelpSnapshotPublisher;
  onBackgroundError(error: unknown): void;
}

export interface HelpActivationService {
  getState(): HelpRuntimeState;
  replaceContributions(contributions: readonly PoHelpContribution[]): void;
  subscribe(listener: (state: HelpRuntimeState) => void): () => void;
  activate(signal?: AbortSignal): Promise<HelpRuntimeState>;
  deactivate(): HelpRuntimeState;
  dispose(): void;
}

export interface HelpFetchResponse {
  /** Optional only for compatibility with injected, already-buffered fetchers. */
  body?: ReadableStream<Uint8Array> | null;
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type HelpFetch = (
  input: string,
  init: { signal: AbortSignal; redirect: 'manual' },
) => Promise<HelpFetchResponse>;
