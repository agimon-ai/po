import type { InteractionCaptureProvider } from '@agimon-ai/po-style-system-tooling';

export interface StoryInteractionProvider {
  readonly version: 1;
  readonly id: string;
  readonly priority: number;
  readonly capture: InteractionCaptureProvider;
}

export interface StoryInteractionCapture {
  register(provider: StoryInteractionProvider): () => void;
  current(): InteractionCaptureProvider | undefined;
}
