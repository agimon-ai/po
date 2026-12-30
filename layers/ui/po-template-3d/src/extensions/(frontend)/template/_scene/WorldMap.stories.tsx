import { StagedUpdateReady, StoryFrame } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';

import { JourneyDashboard } from '../_views/JourneyDashboard.fixture';
import { WorldMap } from './WorldMap';

export const meta = { title: 'Studio/WorldMap', component: WorldMap, tags: ['style-system', 'mockup'] };
export default meta;

const noop = (): void => undefined;

/** The workspace switcher over the camp, beside the scene's own sound and zoom controls. */
function Switcher() {
  const [open, setOpen] = useState(false);
  return (
    <StoryFrame path="/" className="relative h-screen w-screen overflow-hidden bg-po-deep">
      <JourneyDashboard reduced />
      <WorldMap camps={[]} open={open} setOpen={setOpen} visit={noop} onAddWorkspace={noop} />
    </StoryFrame>
  );
}

export const Playground = { render: () => <Switcher /> };
/** A staged update waits beside the switcher. */
export const UpdateReady = {
  render: () => (
    <StagedUpdateReady>
      <Switcher />
    </StagedUpdateReady>
  ),
};
