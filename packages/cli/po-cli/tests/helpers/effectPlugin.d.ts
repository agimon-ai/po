import { type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { type AnyPoServiceTag, type PoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
type Cleanup = void | (() => void | Promise<void>);
/**
 * A session plugin whose one root receives its owner view of the headless host and its scope service.
 * What `apply` returns runs when the root unwinds (unload, reload or scope close).
 */
export declare function headlessPlugin(name: string, apply: (host: PoHeadlessHostService, scope: PoServerScopeService) => Cleanup | Promise<Cleanup>, options?: {
    readonly inject?: readonly AnyPoServiceTag[];
}): PoEffectServerPlugin;
/**
 * A served host scope, the parent a real hub gives a session: host-scoped contracts (po/db, profile
 * secrets) are bound or provided here, never from the session. Installs `packages` at the host level.
 */
export declare function openHostScope(options: {
    readonly homeDirectory: string;
    readonly dbMigrationSources?: readonly import('@agimon-ai/po-db').MigrationSource[];
    readonly packages?: readonly PoEffectServerPlugin[];
}): Promise<PoServerScope>;
export {};
