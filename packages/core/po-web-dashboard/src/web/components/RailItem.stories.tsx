import { PuzzleIcon, UsersIcon } from '@agimon-ai/po-web-components';

import { RailItem } from './RailItem.tsx';
import { storyTheme } from './Story.fixture.tsx';

const noop = (): void => undefined;

const meta = { title: 'Web/Components/RailItem', component: RailItem, tags: ['style-system', 'mockup'] };
export default meta;

/** The host's rail rows as each template draws them: Advanced (none), Elegant and Desktop, with Team open. */
function Rails({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <div style={storyTheme(scheme)} className="flex gap-6 bg-po-bg p-6 font-sans text-po-text">
      {([undefined, 'elegant', 'desktop'] as const).map((rail) => (
        <nav
          key={rail ?? 'advanced'}
          aria-label={`${rail ?? 'advanced'} rail`}
          data-rail={rail}
          className="group/rail flex w-64 flex-col gap-1 rounded-xl bg-po-rail py-3 data-[rail=desktop]:px-2 data-[rail=elegant]:px-2"
        >
          <RailItem active={false} onOpen={noop} icon={PuzzleIcon} label="Plugins" testId="plugins-open" />
          <RailItem active onOpen={noop} icon={UsersIcon} label="Team" testId="team-open" />
        </nav>
      ))}
    </div>
  );
}

export const Playground = { render: () => <Rails scheme="light" /> };
export const Dark = { render: () => <Rails scheme="dark" /> };
