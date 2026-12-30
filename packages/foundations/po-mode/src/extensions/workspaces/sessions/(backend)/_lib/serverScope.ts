import type { PoHeadlessCommand, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Context } from 'effect';

import type { ModeCatalogService } from '../../../../../schemas/mode';

export interface ModeServerScope {
  readonly catalog: ModeCatalogService;
  readonly api: PoApi;
  readonly command: PoHeadlessCommand;
  readonly hooks: readonly PoHeadlessHook[];
}

export interface ModeServerRuntimeId {
  readonly _poModeServerRuntime: true;
}

/** The session's mode runtime, private to this package's routed files. */
export const ModeServerRuntime = Context.Service<ModeServerRuntimeId, ModeServerScope>(
  '@agimon-ai/po-mode/session-runtime',
);
