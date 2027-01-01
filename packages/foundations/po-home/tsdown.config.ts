import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

/**
 * The whole build. Entries come from the folder tree under src/extensions,
 * and the host entries this package publishes are written to generated/.
 */
// The default id, `home`, is a host slot's name, and a plugin may not take one.
export default defineConfig(poExtension({ packageDir: process.cwd(), pluginId: 'po-home' }));
