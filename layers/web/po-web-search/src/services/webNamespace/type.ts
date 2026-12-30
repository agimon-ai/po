import type { PoHeadlessExecutionContext, PoWebSearchService } from '@agimon-ai/po-core/headless';

import type { WebSearchEffectRunner } from '../webRunTool';

export interface WebNamespaceOptions {
  /** The session's execution context: environment and live history. */
  context: PoHeadlessExecutionContext;
  sessionId: string;
  assertAvailable(): void;
  webSearch?: () => PoWebSearchService | undefined;
  runEffect?: WebSearchEffectRunner;
}
