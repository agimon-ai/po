import { EditIcon, FileIcon, ServerIcon } from '@agimon-ai/po-web-components';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { DockTabs } from './DockTabs.tsx';

const meta = { title: 'Web/Activity/DockTabs', component: DockTabs, tags: ['style-system'] };
export default meta;

const panel = () => null;
const ARTIFACTS = { id: 'artifacts', label: 'Artifacts', icon: FileIcon, panel };
const AUTHOR = { id: 'authoring', label: 'Author', icon: EditIcon, panel };
/** Po Session MCP's face, contributed like any other. */
const MCP = { id: 'mcp', label: 'MCP', icon: ServerIcon, panel };

/** The dock header as ActivityDock draws it, so overflow and spacing match the real rail. */
function Rail({ children }: { children: React.ReactNode }) {
  return (
    <StoryFrame className="w-[360px] bg-po-rail">
      <div className="flex h-16 items-end gap-6 border-b border-po-border-soft px-5">{children}</div>
    </StoryFrame>
  );
}

export const Playground = {
  render: () => (
    <StoryFrame>
      <DockTabs active="activity" onSelect={() => undefined} />
    </StoryFrame>
  ),
};
export const Contributed = {
  render: () => (
    <StoryFrame>
      <DockTabs
        active="notes"
        onSelect={() => undefined}
        contributed={[{ id: 'notes', label: 'session notes', panel: () => null }]}
      />
    </StoryFrame>
  ),
};
/** The Artifacts face carries the count of files the person has not opened yet. */
export const ArtifactsBadge = {
  render: () => (
    <Rail>
      <DockTabs active="activity" onSelect={() => undefined} contributed={[ARTIFACTS]} badges={{ artifacts: 12 }} />
    </Rail>
  ),
};
/** Author just appeared because a document opened: tinted, not selected. Frozen at the start of the fade. */
export const AuthorAppeared = {
  render: () => (
    <Rail>
      <DockTabs
        active="artifacts"
        onSelect={() => undefined}
        contributed={[ARTIFACTS, AUTHOR]}
        badges={{ artifacts: 3 }}
        attention={['authoring']}
      />
    </Rail>
  ),
};
/** Every face at once: the strip scrolls sideways rather than wrapping. */
export const FiveTabs = {
  render: () => (
    <Rail>
      <DockTabs
        active="artifacts"
        onSelect={() => undefined}
        contributed={[MCP, ARTIFACTS, AUTHOR]}
        badges={{ artifacts: 3 }}
      />
    </Rail>
  ),
};
/** Two approvals wait in Activity: its count is rose, beside Artifacts' green count of new files. */
export const ActivityWaiting = {
  render: () => (
    <Rail>
      <DockTabs
        active="artifacts"
        onSelect={() => undefined}
        contributed={[ARTIFACTS]}
        badges={{ artifacts: 3 }}
        waiting={2}
      />
    </Rail>
  ),
};
