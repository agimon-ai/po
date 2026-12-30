import type { PoHostConfig, PoHostPluginOptions } from './type';

export const PROTOCOL_OVERRIDE = 'Protocol';
const TARGETS = new Set(['node', 'cloudflare']);

/** Refuses an option set that cannot compose a platform, before anything is generated. */
export function validateHostOptions(options: PoHostPluginOptions): void {
  if (!TARGETS.has(options.target)) throw new Error(`[po-build] Unknown host target '${String(options.target)}'.`);
  if (options.target === 'cloudflare' && !options.platformModule)
    throw new Error(
      '[po-build] A cloudflare host build needs platformModule (the module exporting CloudflarePlatformLive).',
    );
  if (options.transport === false && options.overrides && PROTOCOL_OVERRIDE in options.overrides)
    throw new Error('[po-build] transport: false leaves no Protocol service, so a Protocol override cannot apply.');
  for (const [name, module] of Object.entries(options.overrides ?? {}))
    if (!name || !module) throw new Error(`[po-build] Override '${name}' needs a service name and a module.`);
}

/** Checks a host build config and returns it unchanged, for typed config files. */
export function defineHostConfig(config: PoHostConfig): PoHostConfig {
  if (typeof config.entry !== 'string' || !config.entry) throw new Error('[po-build] A host config needs an entry.');
  validateHostOptions(config);
  return config;
}
