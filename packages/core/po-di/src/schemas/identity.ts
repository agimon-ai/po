export type DiNodeKey = string;
export type DiScopeId = string;
export type DiGenerationId = number;
export type DiBuildIdentity = string;
export type DiModuleToken = symbol;
export const DI_RUNTIME_INSTANCE_ID = Symbol('po-di/runtime');
export interface DiBindingVersion {
  readonly bindingToken: symbol;
  readonly scopeId: DiScopeId;
  readonly generationId: DiGenerationId;
  readonly structuralVersion: number;
}
