import { useState } from 'react';

import { general, ShellTheme, stations } from './StudioShell.fixture';
import { StationRoster } from './StudioTwoDFloorView';
export const meta = { title: 'Studio/StationRoster', component: StationRoster, tags: ['style-system', 'mockup'] };
export default meta;
function Preview({ overflow, dark, count }: { overflow?: boolean; dark?: boolean; count?: number }) {
  const [selectedId, onSelect] = useState('Po');
  const items =
    count === undefined
      ? stations.slice(0, overflow ? 10 : 8)
      : Array.from({ length: count }, (_, i) => ({
          ...stations[i % stations.length]!,
          id: 'session-' + i,
          slot: i < 8 ? i : null,
        }));
  return (
    <ShellTheme dark={dark}>
      <div className="mx-auto max-w-sm rounded-xl bg-po-panel">
        <StationRoster
          stations={items}
          general={overflow ? [general] : []}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      </div>
    </ShellTheme>
  );
}
export const Playground = { render: () => <Preview /> };
export const PlaygroundDark = { render: () => <Preview dark /> };
export const OverflowAndGeneral = { render: () => <Preview overflow /> };
export const OverflowAndGeneralDark = { render: () => <Preview overflow dark /> };

export const Empty = { render: () => <Preview count={0} /> };
export const One = { render: () => <Preview count={1} /> };
export const Five = { render: () => <Preview count={5} /> };
export const Nine = { render: () => <Preview count={9} /> };
export const HundredDuplicates = { render: () => <Preview count={100} /> };
