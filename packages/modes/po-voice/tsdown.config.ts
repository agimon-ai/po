import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({
  packageDir: process.cwd(),
  entry: { voiceWorker: 'src/services/voiceWorker/sync.ts' },
});
if (!Array.isArray(routed)) throw new Error('voice requires its web bundle.');

// Effect is not a host-provided module in either client composition.
const bundled = /^effect(?:[/]|$)/u;
export default defineConfig(
  routed.map((config) => {
    if ('voiceWorker' in config.entry)
      return {
        ...config,
        exports: {
          ...('exports' in config && typeof config.exports === 'object' ? config.exports : {}),
          exclude: ['voiceWorker'],
        },
      };
    if (!('external' in config) || !('extensions/web' in config.entry || 'extensions/native' in config.entry)) {
      return { ...config, exports: false };
    }
    return {
      ...config,
      exports: false,
      external: (id: string) => !bundled.test(id) && config.external(id),
      deps: { alwaysBundle: [bundled] },
      outputOptions: {
        // Omit documentation examples containing imports; preserve licenses and annotations.
        comments: { jsdoc: false, legal: true, annotation: true },
        // Shared helpers use the shell's singleton identity through its admitted native SDK.
        ...('extensions/native' in config.entry
          ? {
              paths: {
                '@agimon-ai/po-core/clientMetadata': '@agimon-ai/po-core/native',
                '@agimon-ai/po-web-security/browser': '@agimon-ai/po-core/native',
              },
            }
          : {}),
      },
    };
  }),
);
