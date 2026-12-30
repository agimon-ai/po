import { defineWebPlugin, HOST_SLOTS } from '@agimon-ai/po-core/web';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { templateConfig } from '../../components/Template.fixture.tsx';
import { installWebPlugins, resetWebPlugins } from '../../lib/pluginRegistry';
import { templateStore } from '../../stores/templateStore';
import { BackdropSettings } from './BackdropSettings.tsx';

const meta = { title: 'Web/BackdropSettings', component: BackdropSettings, tags: ['style-system'] };
export default meta;

// The grids answer their section's width (a container query), so the frame needs a definite one.
const CONTAINER_FRAME = 'mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6';

/** Stand-ins: the dashboard cannot import the bamboo package, so a token-painted hill takes its place. */
const bamboo = defineWebPlugin({
  id: 'backdrop-bamboo',
  fills: [
    {
      slot: HOST_SLOTS.backdrop,
      id: 'bamboo',
      data: { label: 'Po bamboo', description: 'Po in the bamboo, painted in ink on silk.' },
      component: () => (
        <div className="absolute inset-0 bg-gradient-to-b from-po-blue/40 to-po-bg">
          <div className="absolute -inset-x-1/4 -bottom-1/3 h-2/3 rounded-full bg-po-green/70" />
        </div>
      ),
    },
  ],
});
const starfield = defineWebPlugin({
  id: 'acme',
  fills: [
    {
      slot: HOST_SLOTS.backdrop,
      id: 'starfield',
      data: { label: 'Starfield', description: 'From acme.' },
      component: () => <div className="absolute inset-0 bg-po-deep" />,
    },
  ],
});

function seed(backdrop?: string): void {
  resetWebPlugins();
  installWebPlugins([bamboo, starfield]);
  const values = { ...templateConfig.values };
  if (backdrop !== undefined) values['web.backdrop'] = { value: backdrop, origin: 'host', scope: 'both' };
  templateStore.setState(() => ({ host: { config: { ...templateConfig, values }, loading: false, saving: false } }));
}

export const Playground = {
  render: () => {
    seed();
    return (
      <StoryFrame className={CONTAINER_FRAME}>
        <BackdropSettings />
      </StoryFrame>
    );
  },
};

export const ChosenFromPlugin = {
  render: () => {
    seed('acme/starfield');
    return (
      <StoryFrame className={CONTAINER_FRAME}>
        <BackdropSettings />
      </StoryFrame>
    );
  },
};

export const NotInstalled = {
  render: () => {
    seed('gone/away');
    return (
      <StoryFrame className={CONTAINER_FRAME}>
        <BackdropSettings />
      </StoryFrame>
    );
  },
};
