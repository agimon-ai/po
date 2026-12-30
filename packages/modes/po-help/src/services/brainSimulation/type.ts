import type { BrainSimulationState } from '../../types/apiRoutes';

export interface BrainSimulation {
  readonly scopeId: string;
  simulation(signal?: AbortSignal): BrainSimulationState;
  setSimulation(value: BrainSimulationState, signal?: AbortSignal): BrainSimulationState;
  dispose(): void;
}
