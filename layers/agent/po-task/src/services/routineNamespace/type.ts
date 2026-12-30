export interface RoutineNamespaceOptions {
  sessionId: string;
  inspect(): Promise<unknown>;
  readonly signal?: AbortSignal;
  assertAvailable(): void;
}
