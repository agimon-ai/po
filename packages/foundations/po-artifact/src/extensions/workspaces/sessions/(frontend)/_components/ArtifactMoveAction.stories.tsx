import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { DEFAULT_FILE_BROWSER_FILTERS, FileBrowser, FilePreview } from '@agimon-ai/po-web-components';
import { useLayoutEffect } from 'react';

import { artifactMoveNotice } from '../_lib/artifactsStore';
import type { ArtifactMoveNotice } from '../_lib/artifactView';
import { ArtifactMoveAction } from './ArtifactMoveAction';
import { ArtifactMoveNoticeBar } from './ArtifactPreviewPanel';
import { ArtifactShareDialog } from './ArtifactShareDialog';

const NOW = Date.UTC(2026, 9, 22, 9, 0);
const PERSONAL = [{ id: 'personal', label: 'Personal' }];
const SPACES = [...PERSONAL, { id: 'team', label: 'Team' }];
const CLASH = 'A file named session-changes-inbox.md is already in Personal. Nothing was moved.';
const ITEM = { path: 'plans/session-changes-inbox.md', name: 'session-changes-inbox.md', size: 14000, modifiedAt: NOW };

function useLightTheme() {
  useLayoutEffect(() => {
    applyTheme(builtinTheme('po-one-light')!, document.documentElement);
  }, []);
}

function MoveStory({
  pending,
  error,
  spaces = PERSONAL,
  name = 'brief.md',
}: {
  /** The space a move is running to. */
  pending?: string;
  error?: string;
  spaces?: readonly { id: string; label: string }[];
  name?: string;
}) {
  useLightTheme();
  return (
    <div className="flex h-screen w-screen">
      <FilePreview
        source="Artifact"
        path={name}
        preview={{ path: name, content: '# Brief', mimeType: 'text/markdown' }}
        actions={
          <ArtifactMoveAction label={name} spaces={spaces} pendingSpace={pending} error={error} onMove={() => {}} />
        }
      />
    </div>
  );
}

/** The session's Artifacts face with the move menu on each row. */
function RowStory({ pending = false, error }: { pending?: boolean; error?: string }) {
  useLightTheme();
  return (
    <div className="flex h-[720px] w-[360px] min-h-0 flex-col border-l border-po-border-soft">
      <FileBrowser
        label="Artifacts"
        emptyDescription="Files Po makes in this session show up here."
        items={[ITEM]}
        now={NOW}
        layout="tree"
        onLayoutChange={() => {}}
        query=""
        onQueryChange={() => {}}
        searchOpen={false}
        onSearchOpenChange={() => {}}
        filters={{ ...DEFAULT_FILE_BROWSER_FILTERS, location: 'artifacts' }}
        onFiltersChange={() => {}}
        sort="modified"
        direction="desc"
        onSortChange={() => {}}
        expanded={new Set(['plans'])}
        onToggleFolder={() => {}}
        onOpen={() => {}}
        renderRowActions={(item) => (
          <ArtifactMoveAction
            menu
            label={item.name}
            spaces={PERSONAL}
            pendingSpace={pending ? 'personal' : undefined}
            error={error}
            onMove={() => {}}
          />
        )}
      />
    </div>
  );
}

/** The list's notice after a move settles, with the way to the file in its space. */
function NoticeStory({ notice }: { notice: ArtifactMoveNotice }) {
  useLightTheme();
  useLayoutEffect(() => {
    artifactMoveNotice.update('story', () => notice);
  }, [notice]);
  return (
    <div className="w-[360px] border-l border-po-border-soft py-2">
      <ArtifactMoveNoticeBar sessionId="story" className="px-5" openPage={() => {}} />
    </div>
  );
}

const MOVED = { path: ITEM.path, space: 'Personal', reference: '@space:personal/plans/session-changes-inbox.md' };

export default { title: 'Artifacts/Move to Artifacts', tags: ['style-system', 'web'] };
export const Playground = { render: () => <MoveStory /> };
/** Only the pressed destination reads Moving; the others wait disabled. */
export const Moving = { render: () => <MoveStory spaces={SPACES} pending="team" /> };
export const NameClash = { render: () => <MoveStory error={CLASH} /> };
/** With a provider space beside Personal, each space gets its own confirmed move. */
export const SeveralSpaces = { render: () => <MoveStory spaces={SPACES} /> };
/** An HTML page says that only the page moves, not the files beside it. Press Move to see the sentence. */
export const HtmlPage = { render: () => <MoveStory name="launch.hyperframes.html" /> };
export const RowActions = { render: () => <RowStory /> };
export const RowMoving = { render: () => <RowStory pending /> };
export const RowNameClash = { render: () => <RowStory error={CLASH} /> };
function ShareDialogStory() {
  useLightTheme();
  return (
    <div className="h-screen w-screen bg-po-bg">
      <ArtifactShareDialog sessionId="story" path="plans/session-changes-inbox.md" onClose={() => {}} />
    </div>
  );
}

function RevealAndShareStory() {
  useLightTheme();
  return (
    <div className="flex h-screen w-screen">
      <FilePreview
        source="Artifact"
        path="brief.md"
        preview={{ path: 'brief.md', content: '# Brief', mimeType: 'text/markdown' }}
        actions={
          <ArtifactMoveAction
            label="brief.md"
            spaces={PERSONAL}
            onMove={() => {}}
            onReveal={() => {}}
            onShare={() => {}}
          />
        }
      />
    </div>
  );
}

export const MovedNotice = { render: () => <NoticeStory notice={{ ...MOVED, partial: false }} /> };
export const PartialNotice = { render: () => <NoticeStory notice={{ ...MOVED, partial: true }} /> };
export const RevealAndShare = { render: () => <RevealAndShareStory /> };
export const ShareDialog = { render: () => <ShareDialogStory /> };
