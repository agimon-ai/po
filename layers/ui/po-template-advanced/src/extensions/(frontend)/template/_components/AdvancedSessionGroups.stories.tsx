import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
} from '@agimon-ai/po-web-components';
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { SessionGroupsView, type SessionGroupsViewProps, sessionGroupOptions } from '@agimon-ai/po-web-dashboard/views';

import { AdvancedSessionCard } from './AdvancedSessionCard';

type Scheme = 'light' | 'dark';

const GROUP_REVIEW = 'review';
const GROUP_RELEASE = 'release';
const GROUP_INFRA = 'infra';
const HOST_STUDIO = 'Studio Mac';
const WORKSPACE_SCOPE = 'po-studio · Studio Mac';

const SESSIONS = [
  railSession({
    id: 'gate',
    name: 'gate review',
    ordinal: 1,
    active: true,
    git: { branch: 'feat/session-groups', dirty: true },
    groups: [GROUP_REVIEW, GROUP_RELEASE],
  }),
  railSession({
    id: 'docs',
    name: 'docs pass',
    ordinal: 2,
    status: 'idle · done 14m ago',
    git: { branch: 'main', dirty: false },
    groups: [GROUP_REVIEW],
  }),
  railSession({
    id: 'scratch',
    name: 'scratch',
    ordinal: 3,
    status: 'fresh session · nothing sent yet',
    groups: [GROUP_RELEASE],
  }),
  railSession({
    id: 'native',
    name: 'native shell',
    ordinal: 4,
    status: 'idle · done 1h ago',
    git: { branch: 'fix/expo-build', dirty: false },
  }),
  railSession({
    id: 'many',
    name: 'many groups',
    ordinal: 5,
    status: 'idle · done 3h ago',
    git: { branch: 'chore/deps', dirty: false },
    groups: [GROUP_REVIEW, GROUP_RELEASE, GROUP_INFRA, 'web-dashboard', 'native'],
  }),
];

const actions = templateRailStub().rail.actions;

function Rail({ scheme = 'light' }: { scheme?: Scheme }) {
  return (
    <div style={storyTheme(scheme)} className="w-[300px] bg-po-rail p-2 font-sans text-po-text">
      <div className="flex flex-col gap-1">
        {SESSIONS.map((session) => (
          <AdvancedSessionCard key={session.id} session={session} actions={actions} />
        ))}
      </div>
    </div>
  );
}

/** Step 1: hover a card, open its menu, and pick the "Groups" item beside Rename. */
function MenuOpen() {
  const session = { ...SESSIONS[1]!, active: false };
  return (
    <div style={storyTheme('light')} className="h-screen w-screen bg-po-bg font-sans text-po-text">
      <div className="w-[300px] bg-po-rail p-2">
        <div className="relative rounded-lg bg-po-panel">
          <AdvancedSessionCard session={session} actions={actions} />
          {/* The card's own menu opens from state; this stands in for it, open, at the same spot. */}
          <div className="absolute top-2 right-2">
            <DropdownMenu open modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" title="session actions" className="bg-po-deep text-po-hi">
                  <KebabIcon className="h-3 w-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent style={storyTheme('light')} align="start">
                <DropdownMenuItem>Rename</DropdownMenuItem>
                <DropdownMenuItem className="bg-po-panel">Groups</DropdownMenuItem>
                <DropdownMenuItem>Restart</DropdownMenuItem>
                <DropdownMenuItem variant="destructive">Remove</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>
    </div>
  );
}

const noop = (): void => undefined;

/** Step 2: the redesigned two-view dialog for "docs pass" on Studio Mac. */
function GroupsDialog(
  props: Partial<
    Pick<
      SessionGroupsViewProps,
      | 'view'
      | 'query'
      | 'active'
      | 'dirty'
      | 'renaming'
      | 'deleting'
      | 'confirmDiscard'
      | 'remoteConflict'
      | 'offline'
      | 'readOnly'
      | 'bulkNotice'
      | 'error'
    >
  > & {
    value: string[];
    emptyCatalog?: boolean;
  },
) {
  const { emptyCatalog = false, ...viewProps } = props;
  const hostOptions = emptyCatalog ? [] : sessionGroupOptions(SESSIONS, 'docs');
  const options = emptyCatalog ? [] : sessionGroupOptions(SESSIONS, 'docs', props.value);
  const title = props.view === 'manage' ? `Manage groups on ${HOST_STUDIO}` : 'Groups for docs pass';
  return (
    <div style={storyTheme('light')} className="h-screen w-screen bg-po-bg">
      <Dialog open>
        <DialogContent width="sm" style={storyTheme('light')} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <p className="text-sm text-po-dim">{WORKSPACE_SCOPE}</p>
          </DialogHeader>
          <DialogBody>
            <SessionGroupsView
              sessionName="docs pass"
              hostLabel={HOST_STUDIO}
              options={options}
              hostOptions={hostOptions}
              query=""
              {...viewProps}
              onQueryChange={noop}
              onToggle={noop}
              onCreate={noop}
              onActive={noop}
              onOpenManage={noop}
              onBackToSession={noop}
              onDone={noop}
              onKeepEditing={noop}
              onDiscardChanges={noop}
              onToggleConflictDiff={noop}
              onUseLatest={noop}
              onKeepDraft={noop}
              onRenameStart={noop}
              onRenameDraft={noop}
              onRenameConfirm={noop}
              onDeleteStart={noop}
              onDeleteConfirm={noop}
              onRowCancel={noop}
              onRefreshGroups={noop}
              onRetryBulk={noop}
              onCancel={noop}
              onSave={noop}
            />
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const meta = { title: 'Templates/Advanced/Session groups', component: Rail, tags: ['style-system'] };
export default meta;

/** Cards with and without a branch, with one, several, wrapping, and no groups. */
export const Playground = { render: () => <Rail /> };

export const Dark = { render: () => <Rail scheme="dark" /> };

/** Step 1: the card's action menu; "Groups" opens the dialog beside Rename. */
export const OpenMenu = { render: () => <MenuOpen /> };

/** Step 2a: Session view with an empty host catalog. */
export const EditGroupsEmpty = { render: () => <GroupsDialog value={[]} dirty={false} emptyCatalog /> };

/** Step 2b: Session view with messaging helper, neutral selected chips, and group checkboxes. */
export const EditGroups = {
  render: () => <GroupsDialog value={[GROUP_REVIEW, GROUP_RELEASE]} active={GROUP_INFRA} />,
};

/** Step 2c: Typing filters the list and offers to create a new group. */
export const CreateGroup = { render: () => <GroupsDialog value={[GROUP_REVIEW]} query="qa" /> };

/** Step 2d: Long wrapping invalid create explains the 32-character limit. */
export const CreateGroupInvalid = {
  render: () => <GroupsDialog value={[GROUP_REVIEW]} query="a-group-name-that-is-far-too-long-to-keep" />,
};

/** Dirty-close inline guard before discarding unsaved membership edits. */
export const DirtyCloseGuard = {
  render: () => <GroupsDialog value={[GROUP_REVIEW, GROUP_RELEASE]} confirmDiscard="close" />,
};

/** Remote update arrived while editing: expandable Review latest groups diff. */
export const StaleDraftConflict = {
  render: () => (
    <GroupsDialog
      value={[GROUP_REVIEW, GROUP_RELEASE]}
      remoteConflict={{ added: [GROUP_INFRA], removed: [], expanded: true }}
    />
  ),
};

/** Host went offline while editing: preserves draft and disables Save/Manage. */
export const OfflineHost = {
  render: () => <GroupsDialog value={[GROUP_REVIEW, GROUP_RELEASE]} offline />,
};

/** Host Manage view: lists persisted groups on Studio Mac with immediate Rename/Delete. */
export const ManageHostGroups = {
  render: () => <GroupsDialog view="manage" value={[GROUP_REVIEW, GROUP_RELEASE]} />,
};

/** Host Manage view: rename collision merge warning explaining messaging impact. */
export const RenameGroupMerge = {
  render: () => (
    <GroupsDialog
      view="manage"
      value={[GROUP_REVIEW, GROUP_RELEASE]}
      renaming={{ group: GROUP_RELEASE, draft: GROUP_REVIEW }}
    />
  ),
};

/** Host Manage view: host-scoped delete confirmation. */
export const DeleteGroup = {
  render: () => <GroupsDialog view="manage" value={[GROUP_REVIEW, GROUP_RELEASE]} deleting={GROUP_INFRA} />,
};

/** Host Manage view: valid no-op when 0 writable sessions matched. */
export const BulkNoneWritable = {
  render: () => (
    <GroupsDialog
      view="manage"
      value={[GROUP_REVIEW]}
      bulkNotice={{
        tone: 'status',
        message: 'No writable sessions in “review” on Studio Mac changed. Read-only members stay unchanged.',
      }}
    />
  ),
};

/** Host Manage view: structured partial failure with Refresh groups action. */
export const BulkPartialFailure = {
  render: () => (
    <GroupsDialog
      view="manage"
      value={[GROUP_REVIEW]}
      bulkNotice={{
        tone: 'warning',
        message:
          'Updated 2 sessions on Studio Mac; 1 failed. Could not refresh groups from Studio Mac; check connection before retrying.',
        canRefresh: true,
        canRetry: true,
      }}
    />
  ),
};

/** Host Manage view: generic HTTP unknown-outcome failure (kind: failed) prioritizing Refresh ahead of Retry. */
export const BulkGenericFailed = {
  render: () => (
    <GroupsDialog
      view="manage"
      value={[GROUP_REVIEW]}
      bulkNotice={{
        tone: 'warning',
        message:
          'Could not confirm whether Studio Mac finished updating “review”. The host answered 502. Refresh groups from Studio Mac before retrying.',
        canRefresh: true,
        canRetry: true,
      }}
    />
  ),
};
