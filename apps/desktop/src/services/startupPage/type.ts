export interface BambooBackdropImages {
  grain: string;
  topLeft: string;
  bottomLeft: string;
  right: string;
}

export interface BambooBackdropLayout {
  right: { aspectRatio: string };
  topLeft: { height: string; maxWidth: string };
  bottomLeft: { height: string; maxWidth: string };
}

export interface StartupPageInput {
  iconUrl: string;
  backdrop: BambooBackdropImages;
  layout: BambooBackdropLayout;
  colors: unknown;
}

/** What a button on the startup page asks the main process to do. */
export type RecoveryAction = 'retry' | 'open-log' | 'safe-mode';

export type StartupStepState = 'done' | 'current' | 'waiting';

export interface StartupScreenAction {
  label: string;
  action: RecoveryAction;
  busy?: true;
  disabled?: true;
}

/** The content of the startup page. Its text is written into the page as is, so it only comes from Po's own source. */
export interface StartupScreen {
  title: string;
  message: string;
  /** Red marks a real failure; the caution tone marks a choice the person can take their time over. */
  tone?: 'error' | 'caution';
  steps?: readonly { label: string; state: StartupStepState }[];
  facts?: readonly { term: string; detail: string }[];
  /** The first action is the one filled primary. */
  actions?: readonly StartupScreenAction[];
}
