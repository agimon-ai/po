import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';

import type { ImagegenParamsSchema } from '../../schemas/imagegen';

export interface ImagegenNamespaceOptions {
  /** The session's execution context: the image capability and session identity. */
  context: PoHeadlessExecutionContext;
  /** The routed `imagegen` tool; the namespace runs the same generate, save and promote path. */
  tool: PoHeadlessTool<typeof ImagegenParamsSchema>;
}
