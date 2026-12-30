/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. `Playground` is the story the Po style-system extension renders
 * by default. Dark and narrow targets are the same exports rendered with
 * `darkMode` and a 360px width.
 */
import type { ReactNode } from 'react';

import {
  AlertIcon,
  FileIcon,
  FolderIcon,
  LockIcon,
  MessageIcon,
  MonitorIcon,
  SearchIcon,
  TaskIcon,
} from '../icons/icons';
import { EmptyState } from './EmptyState';
import { Kbd } from './Kbd';
import { LoadingState } from './LoadingState';
import { Panel, PanelHeader } from './Panel';

const meta = {
  title: 'Components/EmptyState',
  component: EmptyState,
  tags: ['style-system'],
};

export default meta;

const noop = () => {};

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs text-po-dim uppercase tracking-widest">{label}</span>
      {children}
    </div>
  );
}

export const Playground = {
  render: () => (
    <div className="flex w-screen max-w-full flex-col gap-6 bg-po-bg p-6">
      <Section label="title only">
        <EmptyState title="No sessions yet" />
      </Section>
      <Section label="icon, guidance and one action">
        <EmptyState
          icon={<MessageIcon />}
          title="No sessions yet"
          description="Start a session to work with Po. No workspace needed."
          action={{ label: 'New session', onAction: noop }}
        />
      </Section>
      <Section label="as a list row">
        <ul className="flex flex-col">
          <EmptyState as="li" size="compact" icon={<SearchIcon />} title="No results" />
        </ul>
      </Section>
    </div>
  ),
};

export const Sizes = {
  render: () => (
    <div className="flex w-screen max-w-full flex-col gap-6 bg-po-bg p-6">
      <Section label="page">
        <EmptyState
          size="page"
          icon={<MessageIcon />}
          title="No session yet"
          description="Start a session to work with Po, or add a workspace to work in a folder."
          action={{ label: 'New session', onAction: noop }}
          secondaryAction={{ label: 'Add workspace', onAction: noop }}
        >
          <span className="text-sm text-po-dim">
            Press <Kbd>N</Kbd> to start a session
          </span>
        </EmptyState>
      </Section>
      <Section label="panel">
        <EmptyState
          icon={<FolderIcon />}
          title="No worktrees yet"
          description="A worktree gives a branch its own checkout, so a long change never touches this one."
          action={{ label: 'New worktree', onAction: noop }}
        />
      </Section>
      <Section label="compact">
        <div className="w-full max-w-72">
          <EmptyState
            size="compact"
            icon={<TaskIcon />}
            title="No tasks yet"
            description="Po adds tasks here as it works."
          />
        </div>
      </Section>
      <Section label="plain, inside a card">
        <Panel className="w-full max-w-72">
          <PanelHeader>
            <span className="text-sm font-semibold text-po-hi">Calendar</span>
          </PanelHeader>
          <EmptyState
            size="compact"
            surface="plain"
            title="Nothing scheduled"
            description="Events you schedule show up here."
          />
        </Panel>
      </Section>
      <Section label="inline, under an activity header">
        <Panel className="w-full max-w-72">
          <PanelHeader>
            <span className="text-sm font-semibold text-po-hi">Tasks</span>
          </PanelHeader>
          <div className="px-3 pb-3">
            <EmptyState size="inline" title="No tasks yet" description="Po adds tasks here as it works." />
          </div>
        </Panel>
      </Section>
    </div>
  ),
};

export const WithGuidanceAndActions = {
  render: () => (
    <div className="flex w-screen max-w-full flex-col gap-6 bg-po-bg p-6">
      <Section label="primary only">
        <EmptyState
          icon={<MessageIcon />}
          title="No workflow runs yet"
          description="Launch a workflow to run a set of steps on its own."
          action={{ label: 'Launch workflow', onAction: noop }}
        />
      </Section>
      <Section label="no match, clear the filter">
        <EmptyState
          icon={<SearchIcon />}
          title="Nothing matches “deploy”"
          description="Try another word, or clear the search to see every run."
          secondaryAction={{ label: 'Clear search', onAction: noop }}
        />
      </Section>
      <Section label="compact, with a quiet action">
        <div className="w-full max-w-72">
          <EmptyState
            size="compact"
            icon={<MessageIcon />}
            title="No sessions yet"
            description="Start a session to work with Po. No workspace needed."
            action={{ label: 'New session', onAction: noop }}
          />
        </div>
      </Section>
    </div>
  ),
};

export const ErrorTone = {
  render: () => (
    <div className="flex w-screen max-w-full flex-col gap-6 bg-po-bg p-6">
      <Section label="panel">
        <EmptyState
          tone="error"
          icon={<AlertIcon />}
          title="Could not load this workspace"
          description="Po lost the connection to its host. It will try again on its own."
          action={{ label: 'Try again', onAction: noop }}
          secondaryAction={{ label: 'Show sessions', onAction: noop }}
        />
      </Section>
      <Section label="compact">
        <div className="w-full max-w-72">
          <EmptyState
            size="compact"
            tone="error"
            icon={<AlertIcon />}
            title="Metrics are unavailable"
            description="The log query failed."
            action={{ label: 'Try again', onAction: noop }}
          />
        </div>
      </Section>
      <Section label="inline">
        <div className="w-full max-w-64">
          <EmptyState
            size="inline"
            tone="error"
            title="Po could not load approval requests."
            action={{ label: 'Try again', onAction: noop }}
          />
        </div>
      </Section>
    </div>
  ),
};

/**
 * One look per situation, so the same problem reads the same everywhere. Only a real
 * failure is red; missing, folder, offline, permission and unsupported stay calm.
 */
export const States = {
  render: () => (
    <div className="grid w-screen max-w-full grid-cols-1 gap-6 bg-po-bg p-6 md:grid-cols-2">
      <Section label="loading">
        <LoadingState label="Reading this file" />
      </Section>
      <Section label="empty">
        <EmptyState icon={<FolderIcon />} title="No files yet" description="Files Po makes for you show up here." />
      </Section>
      <Section label="folder">
        <EmptyState
          icon={<FolderIcon />}
          title="This is a folder"
          description="settings-directory-approved holds 10 files."
          action={{ label: 'Show files', onAction: noop }}
        />
      </Section>
      <Section label="missing">
        <EmptyState
          icon={<FileIcon />}
          title="File not found"
          description="Po could not find brief.md. It may have been moved or renamed."
          secondaryAction={{ label: 'Show artifacts', onAction: noop }}
        />
      </Section>
      <Section label="offline">
        <EmptyState
          icon={<MonitorIcon />}
          title="Studio Mac is offline"
          description="This file lives on Studio Mac. It opens again when the computer reconnects."
          secondaryAction={{ label: 'Reconnect', onAction: noop }}
        />
      </Section>
      <Section label="permission">
        <EmptyState
          icon={<LockIcon />}
          title="This file belongs to another workspace"
          description="Open it from that workspace to see it."
        />
      </Section>
      <Section label="unsupported">
        <EmptyState
          icon={<FileIcon />}
          title="This file can't be previewed"
          description="report.bin is 4.2 MB. Download it to open it on this device."
          action={{ label: 'Download', onAction: noop }}
        />
      </Section>
      <Section label="failed">
        <EmptyState
          tone="error"
          title="Couldn't load this file"
          description="Studio Mac didn't answer. Your other files are fine."
          action={{ label: 'Try again', onAction: noop }}
        />
      </Section>
      <Section label="failed, trying again">
        <EmptyState
          tone="error"
          title="Couldn't load this file"
          description="Studio Mac didn't answer. Your other files are fine."
          action={{ label: 'Try again', onAction: noop, loading: true }}
        />
      </Section>
    </div>
  ),
};

/** A failed or offline refresh keeps what the person already sees and says so beside it. */
export const RetainedContent = {
  render: () => (
    <div className="flex w-screen max-w-full flex-col gap-6 bg-po-bg p-6">
      <Section label="offline, showing the last copy">
        <Panel className="w-full max-w-md">
          <PanelHeader>
            <span className="text-sm font-semibold text-po-hi">Artifacts</span>
          </PanelHeader>
          <EmptyState
            size="compact"
            surface="plain"
            icon={<MonitorIcon />}
            title="Studio Mac is offline"
            description="Showing the files from 2 minutes ago."
          />
          <ul className="flex flex-col gap-1 px-3 pb-3 text-sm text-po-text">
            <li>brief.md</li>
            <li>findings.md</li>
          </ul>
        </Panel>
      </Section>
      <Section label="refresh failed, content kept">
        <Panel className="w-full max-w-md">
          <PanelHeader>
            <span className="text-sm font-semibold text-po-hi">Artifacts</span>
          </PanelHeader>
          <EmptyState
            size="compact"
            surface="plain"
            tone="error"
            title="Couldn't refresh the file list"
            description="These are the files Po saw last."
            action={{ label: 'Try again', onAction: noop }}
          />
          <ul className="flex flex-col gap-1 px-3 pb-3 text-sm text-po-text">
            <li>brief.md</li>
            <li>findings.md</li>
          </ul>
        </Panel>
      </Section>
    </div>
  ),
};
