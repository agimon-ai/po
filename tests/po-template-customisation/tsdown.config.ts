import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

/** Entries come from the folder tree under src/extensions, exactly as in a person's own package. */
export default defineConfig(poExtension());
