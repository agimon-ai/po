import type { HostConfigService, WorkspaceConfigService } from '@agimon-ai/po-config';
import type { PlanningModeDefinition } from '@agimon-ai/po-config';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Effect, Path } from 'effect';

import type { PlanModeScope, PlanModesView, PlanModesWrite } from '../../types/planModes';

/** The config files one caller's modes come from. `workspace` is absent for a host mount or a session rooted at Po's home. */
export interface PlanModeFiles {
  readonly host: string;
  readonly workspace?: string;
}

/** What a caller needs to locate and read its files. Values come from the host, never from a request. */
export interface PlanModesRuntime {
  readonly hostConfig: () => HostConfigService | undefined;
  readonly workspaceConfig: () => WorkspaceConfigService | undefined;
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly workspaceRoot?: string;
}

export interface PlanModeSave {
  readonly scope: PlanModeScope;
  readonly id: string;
  readonly definition: PlanningModeDefinition;
  readonly expectedHash: string;
}

export interface PlanModeRemoval {
  readonly scope: PlanModeScope;
  readonly id: string;
  readonly expectedHash: string;
}

export interface PlanModesChange {
  readonly scope: PlanModeScope;
  readonly file: string;
}

export interface PlanModePrograms {
  view(runtime: PlanModesRuntime): Effect.Effect<PlanModesView, Error>;
  save(runtime: PlanModesRuntime, change: PlanModeSave): Effect.Effect<PlanModesWrite, Error>;
  remove(runtime: PlanModesRuntime, change: PlanModeRemoval): Effect.Effect<PlanModesWrite, Error>;
  reload(runtime: PlanModesRuntime, scope?: PlanModeScope): Effect.Effect<PlanModesView, Error>;
}
export interface PlanModes {
  readonly programs?: PlanModePrograms;
  /** False for a session-only copy: a change reaches only that session. */
  readonly shared: boolean;
  files(runtime: PlanModesRuntime): PlanModeFiles;
  /** Read once per file pair and served from memory until a write or reload. */
  view(runtime: PlanModesRuntime): Promise<PlanModesView>;
  save(runtime: PlanModesRuntime, change: PlanModeSave): Promise<PlanModesWrite>;
  remove(runtime: PlanModesRuntime, change: PlanModeRemoval): Promise<PlanModesWrite>;
  /** Rereads after a hand edit. Omit `scope` to reread both files. */
  reload(runtime: PlanModesRuntime, scope?: PlanModeScope): Promise<PlanModesView>;
  /** Told after every write or reload, so sessions can republish their picker. */
  subscribe(listener: (change: PlanModesChange) => void): () => void;
}
