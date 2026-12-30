import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

/**
 * The whole build. Entries come from the folder tree under src/extensions,
 * and the host entries this package publishes are written to generated/.
 */
const routed = poExtension();
if (!Array.isArray(routed)) throw new Error('Infinite Canvas requires its native bundle.');

// The document validator is bundled privately; TypeBox is not a native host module.
const bundled = /^typebox(?:\/|$)/u;
export default defineConfig(
  routed.map((config) =>
    'tsconfig' in config && config.tsconfig === 'tsconfig.native.json'
      ? {
          ...config,
          external: (id: string) =>
            !bundled.test(id) &&
            ('external' in config && typeof config.external === 'function'
              ? config.external(id)
              : !id.startsWith('.') && !id.startsWith('/')),
          deps: { alwaysBundle: [bundled] },
        }
      : config,
  ),
);
