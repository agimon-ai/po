import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

/**
 * The whole build. Entries come from the folder tree under src/extensions,
 * and the host entries this package publishes are written to generated/.
 */
const routed = poExtension();
if (!Array.isArray(routed)) throw new Error('Session MCP requires its client bundles.');
// Native hosts do not supply contract modules. Inline only the pure route helper.
const routes = '@agimon-ai/po-contract/sessionMcpRoutePaths';
export default defineConfig(
  routed.map((config) =>
    config.platform === 'neutral'
      ? {
          ...config,
          external: (id: string) =>
            id !== routes &&
            ('external' in config && typeof config.external === 'function'
              ? config.external(id)
              : !id.startsWith('.') && !id.startsWith('/')),
          deps: { alwaysBundle: [routes] },
        }
      : config,
  ),
);
