/*
 * Plain CSF objects, as the web stories. The file preview's states on the phone, with the
 * same copy as the web `Artifacts/Preview` stories. Only a real failure is red.
 */
import { Effect } from 'effect';
import type { ReactNode } from 'react';

import { FileIcon, FolderIcon, LockIcon, MonitorIcon } from '../icons/icons';
import { EmptyState } from './EmptyState';
import { FileViewer } from './FileViewer';

const meta = {
  title: 'Native/Components/FileViewer',
  component: FileViewer,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const noop = () => {};
// ponytail: the status stories never read the file, so the loader never settles.
const neverLoads = () => Effect.runPromise(Effect.never);

function Viewer({ path, status, listed = true }: { path: string; status?: ReactNode; listed?: boolean }) {
  return (
    <FileViewer
      path={path}
      scopeKey="story"
      item={listed ? { size: 1834, modifiedAt: Date.UTC(2026, 10, 27, 1, 0) } : undefined}
      loadPreview={neverLoads}
      onOpenPath={noop}
      status={status}
    />
  );
}

export const Playground = { render: () => <Viewer path="brief.md" /> };

export const Folder = {
  render: () => (
    <Viewer
      path="canvas/settings-directory-approved/"
      listed={false}
      status={
        <EmptyState
          icon={<FolderIcon size={20} />}
          title="This is a folder"
          description="settings-directory-approved holds 10 files."
          action={{ label: 'Show files', onAction: noop }}
        />
      }
    />
  ),
};

export const Missing = {
  render: () => (
    <Viewer
      path="brief.md"
      status={
        <EmptyState
          icon={<FileIcon size={20} />}
          title="File not found"
          description="Po could not find brief.md. It may have been moved or renamed."
          secondaryAction={{ label: 'Show artifacts', onAction: noop }}
        />
      }
    />
  ),
};

export const Offline = {
  render: () => (
    <Viewer
      path="brief.md"
      status={
        <EmptyState
          icon={<MonitorIcon size={20} />}
          title="Studio Mac is offline"
          description="This file lives on Studio Mac. It opens again when the computer reconnects."
          secondaryAction={{ label: 'Reconnect', onAction: noop }}
        />
      }
    />
  ),
};

export const Denied = {
  render: () => (
    <Viewer
      path="brief.md"
      status={
        <EmptyState
          icon={<LockIcon size={20} />}
          title="This file belongs to another workspace"
          description="Open it from that workspace to see it."
        />
      }
    />
  ),
};

export const Failed = {
  render: () => (
    <Viewer
      path="brief.md"
      status={
        <EmptyState
          tone="error"
          title="Couldn't load this file"
          description="Studio Mac didn't answer. Your other files are fine."
          action={{ label: 'Try again', onAction: noop }}
        />
      }
    />
  ),
};

export const Retrying = {
  render: () => (
    <Viewer
      path="brief.md"
      status={
        <EmptyState
          tone="error"
          title="Couldn't load this file"
          description="Studio Mac didn't answer. Your other files are fine."
          action={{ label: 'Try again', onAction: noop, loading: true }}
        />
      }
    />
  ),
};
