import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';

import type { ModeArguments, ModeDescriptor, ModeState, ModeOwnerActionResult, ModeSessionKind } from './mode';
export interface PoHeadlessMode {
  descriptor: ModeDescriptor;
  initialState: ModeState;
  handleAction(
    actionId: string,
    args: ModeArguments,
    execution: {
      context: PoHeadlessExecutionContext;
      operationId: string;
      sessionKind: ModeSessionKind;
      signal: AbortSignal;
    },
  ): ModeOwnerActionResult | void | Promise<ModeOwnerActionResult | void>;
  onError?(error: unknown): void;
}
