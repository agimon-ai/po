import { useState } from 'react';

import { Hud, ShellTheme, stations } from './StudioShell.fixture';
export const meta = { title: 'Studio/StudioHud', component: Hud, tags: ['style-system', 'mockup'] };
export default meta;
function Preview({ split, dark, day }: { split?: boolean; dark?: boolean; day?: boolean }) {
  const [workspace, setWorkspace] = useState('Harbour');
  return (
    <ShellTheme dark={dark}>
      <Hud
        dark={dark && !day}
        workspace={workspace}
        onSwitch={setWorkspace}
        items={workspace === 'Grove' ? [] : split ? stations : stations.slice(0, 5)}
      />
    </ShellTheme>
  );
}
export const Playground = { render: () => <Preview /> };
export const PlaygroundDark = { render: () => <Preview dark /> };
export const SplitCounts = { render: () => <Preview split /> };
export const SplitCountsDark = { render: () => <Preview split dark /> };

export const DayWithDarkControls = { render: () => <Preview dark day /> };
