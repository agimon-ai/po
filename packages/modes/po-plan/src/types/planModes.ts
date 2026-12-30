import type { PlanningModeDefinition } from '@agimon-ai/po-config';

/** Which config file a mode lives in: the host's `config.yaml` or the workspace's `.po/config.yaml`. */
export type PlanModeScope = 'host' | 'workspace';

/** Where a listed mode comes from. `global` is the person's Global settings: read here, edited there. */
export type PlanModeSource = PlanModeScope | 'global';

export interface PlanModeEntry extends PlanningModeDefinition {
  readonly id: string;
  readonly scope: PlanModeSource;
  /** A workspace mode that replaces a host or global mode with the same id. */
  readonly overridesHost: boolean;
}

/** One file's modes and the hash a write must present to change it (`''` for an absent file). */
export interface PlanModeLayer {
  readonly file: string;
  readonly hash: string;
  readonly modes: Readonly<Record<string, PlanningModeDefinition>>;
}

export interface PlanModesView {
  /** Merged by id, global then host then workspace, a later layer winning; capped at the picker's room. */
  readonly modes: readonly PlanModeEntry[];
  readonly host: PlanModeLayer;
  readonly workspace?: PlanModeLayer;
  /** Ids past the cap, left out of `modes`. */
  readonly hidden: readonly string[];
  /** Set when a file could not be read: `modes` is the last good list, or empty before any. */
  readonly error?: string;
}

export interface PlanModesWrite {
  readonly view: PlanModesView;
  /** False when the file was written but could not be reread: the change is saved, not active yet. */
  readonly active: boolean;
}

/** What the Settings editor holds while the person types; kept through every failed save. */
export interface PlanModeDraft {
  id: string;
  label: string;
  description: string;
  brief: string;
}

export type PlanModeDraftErrors = Partial<Record<keyof PlanModeDraft, string>>;
