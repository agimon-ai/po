import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { useLayoutEffect, useState } from 'react';

import { SpaceRailItem } from './SpaceRailItem';

function RailStory({ active = false }: { active?: boolean }) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme('po-one-light')!, document.documentElement);
  }, []);
  const [activePageId, openPage] = useState<string | null>(active ? 'space' : null);
  return (
    <div className="group/rail w-64 bg-po-rail" data-rail="elegant">
      <SpaceRailItem {...({ activePageId, openPage } as WebPluginSlotProps)} />
    </div>
  );
}

export default { title: 'Space/Sidebar', tags: ['style-system', 'web'] };
export const Playground = { render: () => <RailStory /> };
export const Active = { render: () => <RailStory active /> };
