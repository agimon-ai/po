import { Button, Panel } from '@agimon-ai/po-web-components';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';

import { studioTemplate } from '../_lib/definition';
import { StudioLayoutPreview } from './StudioLayoutPreview.fixture';

export default {
  title: 'Studio/StudioLayoutPreview',
  component: StudioLayoutPreview,
  tags: ['style-system', 'mockup'],
};
function Preview({ initial }: { initial: boolean }) {
  const [dark, setDark] = useState(initial);
  const scheme = dark ? 'dark' : 'light';
  return (
    <main
      data-theme={scheme}
      style={storyTheme(scheme)}
      className="grid min-h-screen w-screen place-items-center bg-po-bg p-4 text-base text-po-text"
    >
      <Panel className="grid w-full max-w-sm gap-3 p-4">
        <div className="aspect-video overflow-hidden rounded-lg">
          <StudioLayoutPreview />
        </div>
        <h1 className="font-semibold text-po-hi">{studioTemplate.label}</h1>
        <p>{studioTemplate.description}</p>
        <p className="text-sm text-po-dim">{studioTemplate.platformNote}</p>
        <Button className="min-h-11" variant="outline" onClick={() => setDark(!dark)}>
          Preview {dark ? 'day' : 'dusk'}
        </Button>
      </Panel>
    </main>
  );
}
export const Playground = { render: () => <Preview initial={false} /> };
export const PlaygroundDark = { render: () => <Preview initial /> };
