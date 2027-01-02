import type { AssistantActionRef, AssistantProgress } from '@agimon-ai/po-core/apiContracts';

export interface ProgressProps {
  name: string;
  role: string;
  progress: AssistantProgress;
  openActionTarget?: (ref: AssistantActionRef) => void;
}
