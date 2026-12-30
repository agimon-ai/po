import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';

import type { FeedbackSession } from '../feedbackSession/type';

export interface FeedbackNamespaceOptions {
  context: PoHeadlessExecutionContext;
  session: FeedbackSession;
  invocation?: typeof PoInvocation.Service;
  signal?: AbortSignal;
  assertActive?(): void;
}
