import { defineWebPlugin } from '@agimon-ai/po-core/web';

import type { SettingsConfigView } from '../../types/settings.ts';
import { webPluginCompositionStore } from '../lib/pluginCompositions';
import { installWebPlugins, resetWebPlugins } from '../lib/pluginRegistry';
import { templateStore } from '../stores/templateStore';
import { STORY_SESSION_ID, STORY_WORKSPACE_ID } from './Story.fixture.tsx';

export const templateConfig: SettingsConfigView = {
  repoRoot: '/workspace/po',
  values: {
    'web.template': { value: 'story-layout', origin: 'host', scope: 'both' },
  },
  hashes: { host: 'story-global', repository: 'story-repository' },
};

export const storyTemplate = defineWebPlugin({
  id: 'story-template',
  templates: [
    {
      id: 'story-layout',
      label: 'Story layout',
      description: 'An isolated complete application for the host boundary.',
      contractVersion: 3,
      app: () => (
        <main data-testid="story-dashboard" className="h-full bg-po-bg p-6 text-po-text">
          The selected template owns this application.
        </main>
      ),
    },
  ],
});

export function seedTemplateStory(phase: 'ready' | 'loading' | 'error' = 'ready', includeTemplate = true): void {
  resetWebPlugins();
  installWebPlugins(includeTemplate ? [storyTemplate] : []);
  const state = { phase, ...(phase === 'error' ? { error: 'The template package could not be loaded.' } : {}) };
  webPluginCompositionStore.setState(() => ({
    ...state,
    mounts: {
      host: state,
      [`workspace:${STORY_WORKSPACE_ID}`]: state,
      [`session:${STORY_SESSION_ID}`]: state,
    },
  }));
  templateStore.setState(() => ({
    host: { config: templateConfig, loading: false, saving: false },
    [`workspace:${STORY_WORKSPACE_ID}`]: { config: templateConfig, loading: false, saving: false },
  }));
}
