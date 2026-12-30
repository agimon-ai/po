import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { StoryInteractionCapture, StoryInteractionProvider } from './type';

export const STORY_INTERACTION_CAPTURE_CONTRACT = defineServiceContract<StoryInteractionCapture>()(
  'po/story-interaction-capture',
  {
    scope: 'session',
    description:
      'Register a v1 story probe runner inside the isolated Playwright context. Own the returned withdrawal with the plugin scope.',
  },
);

export function createStoryInteractionCapture(): StoryInteractionCapture {
  const entries: StoryInteractionProvider[] = [];
  return {
    register(provider) {
      if (
        provider.version !== 1 ||
        !provider.id.trim() ||
        !Number.isSafeInteger(provider.priority) ||
        typeof provider.capture !== 'function'
      )
        throw new Error('Invalid story interaction capture provider');
      const entry = { ...provider };
      // Newest generation wins a tie for the same id during hot replacement.
      entries.unshift(entry);
      entries.sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return () => {
        const index = entries.indexOf(entry);
        if (index >= 0) entries.splice(index, 1);
      };
    },
    current: () => entries[0]?.capture,
  };
}
