import { defineChannelFile } from '@agimon-ai/po-core/web';

// Only authorized Home snapshots supply health data, never session frames.
export default defineChannelFile({ parse: () => null, apply: () => undefined, drop: () => undefined });
