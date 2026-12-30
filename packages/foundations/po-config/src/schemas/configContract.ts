import { defineServerEvent, defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { ConfigChange, GlobalConfigWriter, HierarchicalConfigService } from '../services/configStore/type';
import type { ReviewConfigService } from '../services/reviewConfig/type';
import {
  PO_CONFIG_SERVICE,
  type IPoConfigService,
  type HostConfigService,
  type WorkspaceConfigService,
} from '../types/config';

/**
 * The session's admitted Po configuration. The session root binds it once initialization settles, so a
 * consumer reads it at use time through `scope.resolve(PO_CONFIG_CONTRACT)` or injects it to wait for it.
 */
export const PO_CONFIG_CONTRACT = defineServiceContract<IPoConfigService>(PO_CONFIG_SERVICE, {
  projectionOf: 'po/config-engine',
  scope: 'session',
  description: 'Read the Po configuration snapshot admitted for this session and replace it after a transition.',
});

export const PO_REVIEW_CONFIG_CONTRACT = defineServiceContract<ReviewConfigService>('po/review-config', {
  scope: 'session',
  description: 'Resolve ordered review model candidates and timeout policy for a workspace directory.',
});

export const PO_HOST_CONFIG_CONTRACT = defineServiceContract<HostConfigService>('po/host-config', {
  scope: 'host',
  description: 'Read saved machine policy separately from portable global settings.',
});
export const PO_WORKSPACE_CONFIG_CONTRACT = defineServiceContract<WorkspaceConfigService>('po/workspace-config', {
  scope: 'workspace',
  description: 'Read the admitted workspace settings file or preview effective saved settings.',
});

/** A host may admit a different config root, home or issuer member for each session. */
export const PO_SAVED_CONFIG_CONTRACT = defineServiceContract<{
  readonly host: HostConfigService;
  readonly workspace: WorkspaceConfigService;
}>('po/saved-config', {
  scope: 'session',
  description: 'Preview saved settings using the session starter and admitted config locations.',
});

/**
 * The hierarchical config store at each server scope. A plugin resolves the nearest one through
 * `createConfigStoreProxy(scope)` or `acquireConfigStore(scope, options)` from `@agimon-ai/po-config/configStore`:
 * session sees `session > workspace > host > global > defaults`, workspace drops the session layer, host keeps
 * `host > global > defaults`. One contract per scope because a contract's scope must match the mount providing it.
 */
export const PO_HOST_CONFIG_STORE_CONTRACT = defineServiceContract<HierarchicalConfigService>('po/host-config-store', {
  scope: 'host',
  description: 'Read, inspect, edit and follow host config with the portable global layer beneath it.',
});
export const PO_WORKSPACE_CONFIG_STORE_CONTRACT = defineServiceContract<HierarchicalConfigService>(
  'po/workspace-config-store',
  {
    scope: 'workspace',
    description: 'Read, inspect, edit and follow workspace config over host and global layers.',
  },
);
export const PO_SESSION_CONFIG_STORE_CONTRACT = defineServiceContract<HierarchicalConfigService>(
  'po/session-config-store',
  {
    scope: 'session',
    description: 'Read, inspect, edit and follow session config overrides over workspace, host and global layers.',
  },
);
/**
 * Optional write-back to the member's portable global settings at the identity issuer. Without a binding, a write to
 * the `global` layer returns `{ applied: false, reason: 'global-read-only' }` with the YAML to apply by hand.
 */
export const PO_GLOBAL_CONFIG_WRITER_CONTRACT = defineServiceContract<GlobalConfigWriter>('po/global-config-writer', {
  scope: 'host',
  description: 'Write portable global settings back to the identity issuer for the current member.',
});

/**
 * A committed config write. A store emits it upward from where it wrote; the host relays host and global writes
 * down to every scope once (`relayed: true`), so every session refreshes its snapshot and store subscribers hear it.
 */
export const PO_CONFIG_CHANGED_EVENT = defineServerEvent<ConfigChange & { readonly relayed?: boolean }>(
  'po/config-changed',
);
