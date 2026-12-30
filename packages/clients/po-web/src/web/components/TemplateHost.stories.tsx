import { installWebPlugins, webPluginCompositionStore } from '@agimon-ai/po-web-dashboard';
import { StoryFrame, seedTemplateStory, storyTemplate } from '@agimon-ai/po-web-dashboard/testing';

import { TemplateHost } from './TemplateHost.tsx';

const meta = { title: 'Web/Components/TemplateHost', component: TemplateHost, tags: ['style-system'] };
export default meta;

function preview(phase: 'ready' | 'loading' | 'error', includeTemplate = true) {
  seedTemplateStory(phase, includeTemplate);
  return (
    <StoryFrame className="h-screen bg-po-bg">
      <TemplateHost />
    </StoryFrame>
  );
}
export const Playground = { render: () => preview('ready') };
export const Loading = { render: () => preview('loading') };
export const Recovery = { render: () => preview('ready', false) };
export const LoadFailure = { render: () => preview('error', false) };

export const BrowserGraphics = {
  render: () => {
    seedTemplateStory();
    installWebPlugins([
      storyTemplate,
      {
        id: 'story-graphics',
        templates: [
          {
            id: 'story-outback',
            contractVersion: 3,
            graphics: 'webgl2-v1',
            label: 'Outback',
            description: 'Browser compatibility check',
            app: () => <main className="p-6 text-po-text">Outback is ready in this browser.</main>,
          },
        ],
      },
    ]);
    webPluginCompositionStore.setState((state) => ({
      ...state,
      template: { id: 'story-outback', mount: { scope: 'host' } },
    }));
    return (
      <StoryFrame className="h-screen bg-po-bg">
        <TemplateHost />
      </StoryFrame>
    );
  },
};
