import type { ReviewModelChoiceOption, ReviewModelTierSummaries } from '../../_lib/modelTiers';

export const triggers = ['Once per changed component', 'On demand'];
export const workspaceTitle = 'Active workspaces on this computer (read-only)';
export interface WorkspaceRow {
  name: string;
  details: string;
  chain: string;
}
export interface StoryControls {
  translate?: (key: string, copy: string) => string;
  scope: string;
  previewError: boolean;
  timingInherited?: boolean;
  gate?: readonly string[];
  message?: string;
  status?: string;
  timingHint?: string;
  enabled: boolean;
  trigger: number;
  reviewer: string | null;
  tiers: ReviewModelTierSummaries;
  models: readonly ReviewModelChoiceOption[];
  initiallyOpen?: boolean;
  readOnly: boolean;
  busy: boolean;
  saved: boolean;
  blocked: boolean;
  missing: boolean;
  inherited: boolean;
  offline: boolean;
  disclosure?: string;
  action: string;
  rows: readonly WorkspaceRow[];
  retryRows?: () => void;
  showWorkspaces: () => void;
  proceed: (label: string) => void;
  setReviewer: (model: string | null) => void;
  onEditTiers?: () => void;
  setEnabled: (value: boolean) => void;
  setTrigger: (index: number) => void;
  reset: () => void;
  save: () => void;
}
