import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';

/**
 * What another plugin offers for reading a finding's file in a fuller review,
 * such as source control's diff review. Absent when no installed plugin fills
 * the slot, and the sheet then offers nothing.
 */
export interface FindingReviewAction {
  version: 1;
  label: string;
  /** Opens the review of this workspace-relative path for the props' session. */
  open(props: WebPluginSlotProps, path: string): void;
}
