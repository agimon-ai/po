import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoBrowserService } from '@agimon-ai/po-core/platform';
import type { Effect } from 'effect';

export interface PageNamespaceOptions {
  readonly run: <A, E>(program: Effect.Effect<A, E>) => Promise<A>;
  readonly context: Pick<PoHeadlessExecutionContext, 'sessionId'>;
  readonly browser: PoBrowserService;
}
