import type { DiNodeKey, DiScopeId } from './identity';
export type DiEdgeKind = 'inject' | 'follow' | 'sharedRoot' | 'borrowedBuild';
export type DiCapabilityMode = 'loader' | 'execution';
export type DiDiscoveryPolicy = 'none' | 'on-demand' | 'before-ready';
export type DiCycleKind = 'structural' | 'readiness';
export interface DiReadinessPrerequisite {
  readonly provider: DiNodeKey;
  /** Defaults to 'execution' for execution readiness; ignored in 'loader' closures when set to 'execution'. */
  readonly mode?: DiCapabilityMode;
  readonly optional?: boolean;
  readonly ancestorOnly?: boolean;
  readonly allowDegraded?: boolean;
}
export interface DiNodeDeclaration {
  readonly scopeId: DiScopeId;
  readonly nodeKey: DiNodeKey;
  readonly dependencies: readonly { readonly provider: DiNodeKey; readonly kind: DiEdgeKind }[];
  readonly readiness?: readonly DiReadinessPrerequisite[];
  readonly discoveryPolicy?: DiDiscoveryPolicy;
  readonly allowDegraded?: boolean;
}
export interface DiCycleWitness {
  readonly path: readonly DiNodeKey[];
  readonly kind?: DiCycleKind;
}
export interface DiReadinessClosure {
  readonly id: DiNodeKey;
  readonly mode: DiCapabilityMode;
  readonly mandatory: readonly DiNodeKey[];
  readonly optional: readonly DiNodeKey[];
  readonly degradable: readonly DiNodeKey[];
  readonly missingMandatory: readonly string[];
  readonly missingOptional: readonly string[];
  readonly modes: Readonly<Record<string, DiCapabilityMode>>;
  readonly requiresExecution: boolean;
}
export interface DiPlan {
  readonly order: readonly DiNodeKey[];
  readonly cycles: readonly DiCycleWitness[];
  readonly readinessCycles?: readonly DiCycleWitness[];
}
