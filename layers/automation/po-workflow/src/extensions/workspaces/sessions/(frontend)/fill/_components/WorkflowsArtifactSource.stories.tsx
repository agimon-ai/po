import { FileIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceRowProps } from '../../../../../../types/artifactSource';
import { workflows } from '../../_lib/workflowsStore';
import { WorkflowsBody } from './WorkflowsArtifactSource';
import {
  ARTIFACT_STORY_ITEMS,
  ARTIFACT_STORY_NOW,
  ARTIFACT_STORY_RUNS,
  ARTIFACT_STORY_SESSION,
} from './workflowsArtifactSource.fixtures';

workflows.update(ARTIFACT_STORY_SESSION, (current) => ({ ...current, runs: ARTIFACT_STORY_RUNS }));

/** Stands in for the row Artifacts draws; Artifacts owns opening, age and the actions menu. */
function StoryRow({ label, icon: Icon = FileIcon, badge }: ArtifactSourceRowProps) {
  return (
    <div className="flex h-11 items-center gap-3 px-3">
      {Icon ? <Icon aria-hidden className="size-4 shrink-0 text-po-dim" /> : null}
      <span className="min-w-0 flex-1 truncate text-base text-po-hi">{label}</span>
      {badge}
    </div>
  );
}

function Section({ query = '' }: { query?: string }) {
  const items = ARTIFACT_STORY_ITEMS.filter((item) => item.path.toLowerCase().includes(query));
  return (
    <div className="w-[380px] bg-po-bg p-5">
      <WorkflowsBody
        sessionId={ARTIFACT_STORY_SESSION}
        items={items}
        now={ARTIFACT_STORY_NOW}
        query={query}
        Group={({ children }) => <>{children}</>}
        Tile={() => null}
        Row={StoryRow}
      />
    </div>
  );
}

const meta = {
  title: 'Workflow/WorkflowsArtifactSource',
  component: WorkflowsBody,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;

export const Playground = { render: () => <Section /> };
export const Searching = { render: () => <Section query="draft" /> };
