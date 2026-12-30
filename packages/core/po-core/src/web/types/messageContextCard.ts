import type { ComponentType } from 'react';

import type { WebPluginSlotProps } from './webPluginSlotProps';

/** A Referenced context item a person sent with a message, read back from the transcript. */
export interface MessageContextCardInput {
  sessionId: string;
  /** The timeline entry the context was sent with. */
  entryId: string;
  /** The label the context was sent under. */
  label: string;
  /** The context body exactly as it was sent. */
  body: string;
  /** The delivery Request ID when the message carried one. Random per delivery; never a stable key. */
  requestId?: string;
}

export interface MessageContextCardRenderProps extends WebPluginSlotProps {
  context: MessageContextCardInput;
  /** True for the card at the front of the stack. */
  active: boolean;
}

/** Data contributed through the host's message-context-card slot, for web or native. The first claim wins. */
export interface MessageContextCardContribution {
  claims(context: MessageContextCardInput): boolean;
  component: ComponentType<MessageContextCardRenderProps>;
  /** Called when the person opens the card. Without it the card is display only. */
  open?(context: MessageContextCardInput, props: WebPluginSlotProps): void;
}
