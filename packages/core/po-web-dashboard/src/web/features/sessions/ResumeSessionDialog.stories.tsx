import type { PiSessionHistoryItem, RemovedSessionItem } from '../../../types/hub.ts';
import {
  StoryFrame,
  mockStoryRequests,
  seedStorySession,
  STORY_WORKSPACE_ID,
  STORY_SESSION_ID,
} from '../../components/Story.fixture.tsx';
import { resumeDraftStore, type ResumeDraft } from '../../stores/railDialogStore.ts';
import { ResumeSessionDialog } from './ResumeSessionDialog.tsx';

const history: PiSessionHistoryItem[] = [
  {
    id: STORY_SESSION_ID,
    name: 'state-machine',
    firstMessage: '[author: u-example]\nBuild and reload the session manager.',
    createdAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T11:00:00.000Z',
  },
  {
    id: 'saved-review',
    name: 'Session startup latency',
    firstMessage: 'Find out why opening a cached session takes so long.',
    createdAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T11:00:00.000Z',
  },
  {
    id: 'unnamed-review',
    firstMessage: 'Continue the visual review',
    createdAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T11:00:00.000Z',
  },
];
// Removal time is the item's updatedAt; deletion is 7 days later. Noon UTC keeps the day stable across time zones.
const removed: RemovedSessionItem[] = [
  {
    id: 'removed-spike',
    name: 'Calendar migration spike',
    firstMessage: 'Move the calendar store onto the shared database and keep the old file as a fallback.',
    createdAt: '2026-08-30T12:00:00.000Z',
    updatedAt: '2026-09-03T12:00:00.000Z',
    removedAt: '2026-09-03T12:00:00.000Z',
    purgeAt: '2026-09-10T12:00:00.000Z',
  },
  {
    id: 'removed-unnamed',
    firstMessage: 'Try a quieter empty state for the rail',
    createdAt: '2026-08-28T12:00:00.000Z',
    updatedAt: '2026-09-01T12:00:00.000Z',
    removedAt: '2026-09-01T12:00:00.000Z',
    purgeAt: '2026-09-08T12:00:00.000Z',
  },
];
const restoreGone = 'This session is being deleted or is already gone.';

const meta = {
  title: 'Web/Sessions/ResumeSessionDialog',
  component: ResumeSessionDialog,
  tags: ['style-system', 'mockup'],
};
export default meta;

function preview(
  sessions: PiSessionHistoryItem[],
  options: { removedSessions?: RemovedSessionItem[]; draft?: Partial<ResumeDraft>; paged?: boolean } = {},
) {
  seedStorySession();
  resumeDraftStore.setState(() => ({
    view: 'history',
    query: '',
    selectedId: null,
    busy: false,
    error: '',
    ...options.draft,
  }));
  mockStoryRequests({
    [`GET /api/workspaces/${STORY_WORKSPACE_ID}/history`]: {
      sessions,
      nextCursor: options.paged ? 'older' : undefined,
    },
    [`GET /api/workspaces/${STORY_WORKSPACE_ID}/history?limit=25&cursor=older`]: { sessions: history },
    [`GET /api/workspaces/${STORY_WORKSPACE_ID}/removed`]: { sessions: options.removedSessions ?? removed },
    [`POST /api/workspaces/${STORY_WORKSPACE_ID}/removed/removed-spike/restore`]: Response.json(
      { error: restoreGone },
      { status: 409 },
    ),
  });
  return (
    <StoryFrame>
      <ResumeSessionDialog workspaceId={STORY_WORKSPACE_ID} onClose={() => undefined} />
    </StoryFrame>
  );
}
/** Saved history, the default list. */
const page = Array.from({ length: 25 }, (_, i) => ({
  ...history[0]!,
  id: 'probe-' + String(i),
  name: 'Copilot memory probe ' + String(25 - i),
  firstMessage:
    'Check which preferences survive when I start a new session and switch back to the previous workspace after reloading all of the saved settings.',
}));
export const Playground = {
  render: () => preview([...history.slice(0, 2), ...page.slice(0, 3)], { draft: { selectedId: 'saved-review' } }),
};
export const Paged = { render: () => preview(page, { paged: true }) };
export const Empty = { render: () => preview([]) };
/** Sessions removed in the last 7 days, each with its removal and deletion dates and a restore action. */
export const RemovedWithItems = { render: () => preview(history, { draft: { view: 'removed' } }) };
export const RemovedEmpty = { render: () => preview(history, { removedSessions: [], draft: { view: 'removed' } }) };
/** The hub refused a restore (409): the reason sits in the dialog's error slot. */
export const RestoreFailure = { render: () => preview(history, { draft: { view: 'removed', error: restoreGone } }) };
