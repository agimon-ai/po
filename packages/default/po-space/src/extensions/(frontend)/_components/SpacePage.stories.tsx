import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { EmptyState } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

import type { SpacePageDraftEntry } from '../_lib/spacePageDraft';
import { OpenInSessionDialog, SpaceDeleteDialog, SpaceTrashDialog } from './SpaceDialogs';
import { SpaceView, type SpaceViewProps } from './SpacePage';

const NOW = Date.UTC(2026, 9, 22, 9);
const MINUTE = 60000;
const ITEMS = [
  { path: 'brief.md', name: 'brief.md', size: 200, modifiedAt: NOW - 2 * MINUTE },
  { path: 'plans/launch.md', name: 'launch.md', size: 4200, modifiedAt: NOW - 40 * MINUTE },
  { path: 'images/hero.png', name: 'hero.png', size: 182000, modifiedAt: NOW - 3 * 60 * MINUTE },
];
const PERSONAL = [{ id: 'personal', label: 'Personal' }];
const SEVERAL = [...PERSONAL, { id: 'team', label: 'Team' }];

function SpaceStory({
  empty = false,
  loading = false,
  error,
  spaces = PERSONAL,
  dark = false,
  view,
}: {
  empty?: boolean;
  loading?: boolean;
  error?: string;
  spaces?: readonly { id: string; label: string }[];
  dark?: boolean;
  /** Overrides for the selected file's states: missing, failed, retrying or denied. */
  view?: Partial<SpaceViewProps>;
}) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const [space, setSpace] = useState('personal');
  const [path, setPath] = useState<string | undefined>(empty || loading ? undefined : 'brief.md');
  return (
    <div className="h-screen w-screen">
      <SpaceView
        spaces={spaces}
        space={space}
        onSpaceChange={setSpace}
        items={empty || loading ? [] : ITEMS}
        now={NOW}
        loading={loading}
        error={error}
        onRetry={() => {}}
        onOpen={(item) => setPath(item.path)}
        path={path}
        preview={
          path ? { path, content: '# Brief\n\nKept here for every session.', mimeType: 'text/markdown' } : undefined
        }
        {...view}
      />
    </div>
  );
}

export default { title: 'Space/Page', tags: ['style-system', 'web'] };
export const Playground = { render: () => <SpaceStory /> };
export const Populated = { render: () => <SpaceStory spaces={SEVERAL} /> };
export const Dark = { render: () => <SpaceStory dark /> };
/** With a provider space beside Personal, the filter menu offers both. */
export const SeveralSpaces = { render: () => <SpaceStory spaces={SEVERAL} /> };
export const Empty = { render: () => <SpaceStory empty /> };
export const Loading = { render: () => <SpaceStory loading /> };
export const Error = {
  render: () => <SpaceStory error="Space could not be loaded. The last list is still shown." />,
};
/** The open file is no longer listed after a successful list. */
export const Missing = {
  render: () => <SpaceStory view={{ path: 'old-notes.md', preview: undefined, previewMissing: true }} />,
};
const MEDIA_FAILED = (
  <EmptyState tone="error" title="Couldn't load this file" action={{ label: 'Try again', onAction: () => {} }} />
);
export const MediaFailed = {
  render: () => <SpaceStory view={{ path: 'images/hero.png', media: MEDIA_FAILED }} />,
};
/** The failure stays visible while Try again runs. */
export const Retrying = {
  render: () => (
    <SpaceStory
      view={{
        preview: undefined,
        previewError: "The computer didn't answer in time.",
        onPreviewRetry: () => {},
        previewRetrying: true,
      }}
    />
  ),
};
/** A failing list keeps its names and still shows the selected file. */
export const ListFailedWithSelection = {
  render: () => <SpaceStory error="Couldn't load the file list. Check the connection, then try again." />,
};
/** A refusal hides names and the open file, leaving only Try again. */
export const DeniedWithSelection = { render: () => <SpaceStory spaces={SEVERAL} view={{ denied: true, items: [] }} /> };

export const PostDeleteActiveSpaceUndo = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'MacBook Pro',
        pageHosts: [
          { id: 'host-mac', label: 'MacBook Pro' },
          { id: 'host-studio', label: 'Studio Mac' },
        ],
        activeHostId: 'host-mac',
        onSwitchHost: () => {},
        trashCount: 3,
        onOpenTrash: () => {},
        onCreateSpace: () => {},
        onNewFile: () => {},
        onNewFolder: () => {},
        onOpenInSession: () => {},
        undoBanner: {
          hostId: 'host-mac',
          entry: {
            entryId: 'trash-space-1',
            kind: 'space',
            spaceId: 'product-specs',
            spaceLabel: 'Product Specs',
            name: 'Product Specs',
            deletedAt: NOW,
            itemCount: 4,
            size: 18400,
          },
        },
        onUndoDelete: () => {},
        onDismissUndo: () => {},
      }}
    />
  ),
};

export const HandoffLaunchFailed = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'MacBook Pro',
        trashCount: 2,
        onOpenTrash: () => {},
        onOpenInSession: () => {},
        handoffBanner: {
          kind: 'failed',
          message: 'Session was created but Author could not load this file.',
          sessionId: 'session-new-42',
        },
        onOpenCreatedSession: () => {},
        onDismissHandoff: () => {},
      }}
    />
  ),
};

export const HandoffPreviewOnly = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'MacBook Pro',
        trashCount: 1,
        onOpenTrash: () => {},
        onOpenInSession: () => {},
        handoffBanner: {
          kind: 'preview-only',
          message: 'Opened as preview only because this file is read-only.',
          sessionId: 'session-42',
        },
        onOpenCreatedSession: () => {},
        onDismissHandoff: () => {},
      }}
    />
  ),
};

const TRASH_ENTRIES = [
  {
    entryId: 'trash-file-1',
    kind: 'file' as const,
    spaceId: 'personal',
    spaceLabel: 'Personal',
    originalPath: 'roadmap.md',
    name: 'roadmap.md',
    deletedAt: NOW - 5 * MINUTE,
    itemCount: 1,
    size: 4200,
  },
  {
    entryId: 'trash-space-1',
    kind: 'space' as const,
    spaceId: 'product-specs',
    spaceLabel: 'Product Specs',
    name: 'Product Specs',
    deletedAt: NOW - 12 * MINUTE,
    itemCount: 4,
    size: 18400,
  },
];

export const TrashRestoreCollision = {
  render: () => (
    <>
      <SpaceStory dark spaces={SEVERAL} view={{ hostLabel: 'MacBook Pro', trashCount: TRASH_ENTRIES.length }} />
      <SpaceTrashDialog
        open
        entries={TRASH_ENTRIES}
        collisionEntry={TRASH_ENTRIES[0]}
        onClose={() => {}}
        onRestore={() => {}}
        onPurge={() => {}}
      />
    </>
  ),
};

export const TrashPermanentRemoveConfirm = {
  render: () => (
    <>
      <SpaceStory dark spaces={SEVERAL} view={{ hostLabel: 'MacBook Pro', trashCount: TRASH_ENTRIES.length }} />
      <SpaceDeleteDialog
        open
        title='Permanently remove "roadmap.md"?'
        description='This cannot be undone. "roadmap.md" will be permanently removed from this computer.'
        confirmLabel="Permanently remove"
        onClose={() => {}}
        onConfirm={() => {}}
      />
    </>
  ),
};

const PAGE_ITEMS = [
  {
    path: 'Plan.md',
    name: 'Plan.md',
    size: 320,
    modifiedAt: NOW - 2 * MINUTE,
    mimeType: 'text/markdown',
    kind: 'markdown' as const,
  },
  {
    path: 'Plan/Q4 Launch.md',
    name: 'Q4 Launch.md',
    size: 1200,
    modifiedAt: NOW - 15 * MINUTE,
    mimeType: 'text/markdown',
    kind: 'markdown' as const,
  },
  {
    path: 'Meeting Notes.md',
    name: 'Meeting Notes.md',
    size: 640,
    modifiedAt: NOW - 45 * MINUTE,
    mimeType: 'text/markdown',
    kind: 'markdown' as const,
  },
  {
    path: 'assets/architecture.pdf',
    name: 'architecture.pdf',
    size: 182000,
    modifiedAt: NOW - 3 * 60 * MINUTE,
    mimeType: 'application/pdf',
    kind: 'pdf' as const,
  },
];
const PAGE_FOLDERS = [
  { path: 'Plan', name: 'Plan', modifiedAt: NOW - 2 * MINUTE },
  { path: 'Scratchpad', name: 'Scratchpad', modifiedAt: NOW - 2 * MINUTE },
  { path: 'assets', name: 'assets', modifiedAt: NOW - 2 * MINUTE },
];
const SAMPLE_DRAFT: SpacePageDraftEntry = {
  key: 'local\npersonal\nPlan.md',
  hostId: 'local',
  spaceId: 'personal',
  path: 'Plan.md',
  status: 'clean',
  text: '# Plan\n\nShip the page-first Space workspace with `@space:personal/Plan.md` intact.\n\n## Milestones\n\n- One-click page creation\n- Exact-byte SHA-256 save guards\n- Mobile quick-edit parity\n',
  baseText:
    '# Plan\n\nShip the page-first Space workspace with `@space:personal/Plan.md` intact.\n\n## Milestones\n\n- One-click page creation\n- Exact-byte SHA-256 save guards\n- Mobile quick-edit parity\n',
  baseSha256: 'a'.repeat(64),
  activationGeneration: 1,
  draftVersion: 0,
};
const CONFLICT_DRAFT: SpacePageDraftEntry = {
  ...SAMPLE_DRAFT,
  status: 'conflict',
  text: '# Plan\n\nUpdated milestones from my laptop while an agent also edited this file.\n',
  draftVersion: 3,
  errorMessage: 'This page changed elsewhere while you were editing. Your draft is safe.',
};

export const PagesWorkspaceDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: SAMPLE_DRAFT,
        editorMode: 'split',
        onDraftChange: () => {},
        onCreatePage: () => {},
        onFromTemplate: () => {},
        onOpenInSession: () => {},
        onOpenTrash: () => {},
        trashCount: 2,
      }}
    />
  ),
};

export const PagesWorkspaceLight = {
  render: () => (
    <SpaceStory
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: SAMPLE_DRAFT,
        editorMode: 'split',
        onDraftChange: () => {},
        onCreatePage: () => {},
        onFromTemplate: () => {},
        onOpenInSession: () => {},
        onOpenTrash: () => {},
        trashCount: 2,
      }}
    />
  ),
};

export const NarrowConflictDark = {
  render: () => (
    <div className="mx-auto h-screen max-w-md border-x border-po-border">
      <SpaceStory
        dark
        spaces={SEVERAL}
        view={{
          hostLabel: 'Studio Mac',
          items: PAGE_ITEMS,
          folders: PAGE_FOLDERS,
          path: 'Plan.md',
          draft: CONFLICT_DRAFT,
          editorMode: 'edit',
          onDraftChange: () => {},
          onSaveDraft: () => {},
          onReloadLatest: () => {},
          onKeepMine: () => {},
          onSaveAsCopy: () => {},
          onOpenInSession: () => {},
          onClosePreview: () => {},
        }}
      />
    </div>
  ),
};

export const NarrowConflictLight = {
  render: () => (
    <div className="mx-auto h-screen max-w-md border-x border-po-border">
      <SpaceStory
        spaces={SEVERAL}
        view={{
          hostLabel: 'Studio Mac',
          items: PAGE_ITEMS,
          folders: PAGE_FOLDERS,
          path: 'Plan.md',
          draft: CONFLICT_DRAFT,
          editorMode: 'edit',
          onDraftChange: () => {},
          onSaveDraft: () => {},
          onReloadLatest: () => {},
          onKeepMine: () => {},
          onSaveAsCopy: () => {},
          onOpenInSession: () => {},
          onClosePreview: () => {},
        }}
      />
    </div>
  ),
};

const DIRTY_DRAFT: SpacePageDraftEntry = {
  ...SAMPLE_DRAFT,
  status: 'dirty',
  text: '# Plan\n\nUpdated milestones before saving.\n',
  draftVersion: 2,
};

const MISSING_DIRTY_DRAFT: SpacePageDraftEntry = {
  ...DIRTY_DRAFT,
  status: 'missing',
  errorMessage: 'This page was deleted elsewhere. Your draft is still here.',
};

const SAVE_ERROR_DRAFT: SpacePageDraftEntry = {
  ...DIRTY_DRAFT,
  status: 'error',
  failedOp: 'save',
  errorMessage: 'Save failed.',
};

const LOAD_ERROR_DRAFT: SpacePageDraftEntry = {
  ...SAMPLE_DRAFT,
  status: 'error',
  failedOp: 'load',
  text: '',
  baseText: '',
  baseSha256: undefined,
  errorMessage: 'Network error.',
};

const READ_ONLY_DIRTY_DRAFT: SpacePageDraftEntry = {
  ...DIRTY_DRAFT,
  status: 'read_only',
};

const DENIED_DIRTY_DRAFT: SpacePageDraftEntry = {
  ...DIRTY_DRAFT,
  status: 'denied',
};

const PICKER_SESSIONS = [
  { id: 'sess-1', name: 'Launch checklist', detail: 'Running · 5m ago', state: 'running' as const, eligible: true },
  { id: 'sess-2', name: 'Design review', detail: 'Idle · 1h ago', state: 'idle' as const, eligible: true },
];

export const PagesReadDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: SAMPLE_DRAFT,
        editorMode: 'preview',
        onDraftChange: () => {},
        onCreatePage: () => {},
        onFromTemplate: () => {},
        onOpenInSession: () => {},
        onOpenTrash: () => {},
        trashCount: 2,
      }}
    />
  ),
};

export const PagesReadLight = {
  render: () => (
    <SpaceStory
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: SAMPLE_DRAFT,
        editorMode: 'preview',
        onDraftChange: () => {},
        onCreatePage: () => {},
        onFromTemplate: () => {},
        onOpenInSession: () => {},
        onOpenTrash: () => {},
        trashCount: 2,
      }}
    />
  ),
};

export const PageEditingDirtyDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: DIRTY_DRAFT,
        editorMode: 'edit',
        onDraftChange: () => {},
        onSaveDraft: () => {},
        onOpenInSession: () => {},
      }}
    />
  ),
};

export const PageEditingDirtyLight = {
  render: () => (
    <SpaceStory
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: DIRTY_DRAFT,
        editorMode: 'edit',
        onDraftChange: () => {},
        onSaveDraft: () => {},
        onOpenInSession: () => {},
      }}
    />
  ),
};

export const PageMissingDirtyDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: MISSING_DIRTY_DRAFT,
        editorMode: 'edit',
        onDraftChange: () => {},
        onRecreateHere: () => {},
        onDiscardDraft: () => {},
      }}
    />
  ),
};

export const PageSaveErrorDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: SAVE_ERROR_DRAFT,
        editorMode: 'edit',
        onDraftChange: () => {},
        onSaveDraft: () => {},
      }}
    />
  ),
};

export const PageLoadErrorLight = {
  render: () => (
    <SpaceStory
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: LOAD_ERROR_DRAFT,
        editorMode: 'preview',
        onRetryDraftLoad: () => {},
      }}
    />
  ),
};

export const PageReadOnlyDirtyDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: READ_ONLY_DIRTY_DRAFT,
        editorMode: 'edit',
        onRetryDraftLoad: () => {},
        onDiscardDraft: () => {},
      }}
    />
  ),
};

export const PageDeniedDirtyDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: DENIED_DIRTY_DRAFT,
        editorMode: 'edit',
        onRetryDraftLoad: () => {},
        onDiscardDraft: () => {},
      }}
    />
  ),
};

export const PagesEmptyFoldersOnlyDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={PERSONAL}
      view={{
        hostLabel: 'Studio Mac',
        items: [],
        folders: [{ path: 'archive', name: 'archive', modifiedAt: NOW }],
        path: undefined,
        onCreatePage: () => {},
        onFromTemplate: () => {},
      }}
    />
  ),
};

export const FilesWithSelectionDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'Studio Mac',
        viewMode: 'files',
        items: ITEMS,
        path: 'brief.md',
        onFromTemplate: () => {},
      }}
    />
  ),
};

export const FilesNarrowPreviewDark = {
  render: () => (
    <div className="mx-auto h-screen max-w-md border-x border-po-border">
      <SpaceStory
        dark
        spaces={SEVERAL}
        view={{
          hostLabel: 'Studio Mac',
          viewMode: 'files',
          items: ITEMS,
          path: 'brief.md',
          onClosePreview: () => {},
        }}
      />
    </div>
  ),
};

export const MultiHostTwinLabelDark = {
  render: () => (
    <SpaceStory
      dark
      spaces={SEVERAL}
      view={{
        hostLabel: 'MacBook Pro',
        activeHostId: '111111aaaa',
        pageHosts: [
          { id: '111111aaaa', label: 'MacBook Pro' },
          { id: '111111bbbb', label: 'MacBook Pro' },
        ],
        onSwitchHost: () => {},
        items: PAGE_ITEMS,
        folders: PAGE_FOLDERS,
        path: 'Plan.md',
        draft: SAMPLE_DRAFT,
        editorMode: 'preview',
      }}
    />
  ),
};

function OpenInSessionPickerStory({
  dark = true,
  sessions = PICKER_SESSIONS,
  loading = false,
  error,
}: {
  dark?: boolean;
  sessions?: typeof PICKER_SESSIONS;
  loading?: boolean;
  error?: string;
}) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  return (
    <div className="h-screen w-screen bg-po-bg">
      <OpenInSessionDialog
        open
        fileName="Plan.md"
        spaceLabel="Personal"
        hostLabel="Studio Mac"
        sessions={sessions}
        loading={loading}
        error={error}
        onClose={() => {}}
        onRetry={() => {}}
        onSelectSession={() => {}}
        onCreateSession={() => {}}
      />
    </div>
  );
}

export const OpenInSessionPicker = { render: () => <OpenInSessionPickerStory /> };
export const OpenInSessionPickerPending = { render: () => <OpenInSessionPickerStory loading sessions={[]} /> };
export const OpenInSessionPickerEmpty = { render: () => <OpenInSessionPickerStory sessions={[]} /> };
export const OpenInSessionPickerLoadError = {
  render: () => <OpenInSessionPickerStory sessions={[]} error="Unable to reach Studio Mac." />,
};
