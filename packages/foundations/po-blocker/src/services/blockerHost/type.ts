import type { PoLegacyBlockerSourceService } from '@agimon-ai/po-core/hubChannel';
export interface LegacyBinding {
  legacy(this: void): PoLegacyBlockerSourceService | undefined;
  onLegacyChanged(this: void, listener: () => void): () => void;
  bind(this: void, source: PoLegacyBlockerSourceService): () => void;
}
