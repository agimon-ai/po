import { defineChannelFile } from '@agimon-ai/po-core/web';
// Home summary only. Never accept blocker data from a session frame.
export default defineChannelFile({ parse: () => null, apply: () => undefined, drop: () => undefined });
