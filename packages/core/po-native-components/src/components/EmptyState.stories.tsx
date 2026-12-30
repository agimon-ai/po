/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels and copy match the web story word for word. `Playground` is
 * the story the style-system extension renders by default. Dark and narrow
 * targets are the same exports rendered with `darkMode` and a 360px width.
 */
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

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
import { fontOf } from '../lib/fonts';
import { EmptyState } from './EmptyState';
import { InfoStrip } from './InfoStrip';
import { LoadingState } from './LoadingState';
import { Panel, PanelHeader } from './Panel';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/EmptyState',
  component: EmptyState,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const noop = () => {};

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <SectionLabel>{label}</SectionLabel>
      {children}
    </View>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return <ScrollView contentContainerStyle={styles.frame}>{children}</ScrollView>;
}

export const Playground = {
  render: () => (
    <Frame>
      <Section label="title only">
        <EmptyState title="No sessions yet" />
      </Section>
      <Section label="icon, guidance and one action">
        <EmptyState
          icon={<MessageIcon size={20} />}
          title="No sessions yet"
          description="Start a session to work with Po. No workspace needed."
          action={{ label: 'New session', onAction: noop }}
        />
      </Section>
    </Frame>
  ),
};

export const Sizes = {
  render: () => (
    <Frame>
      <Section label="page">
        <EmptyState
          size="page"
          icon={<MessageIcon size={24} />}
          title="No session yet"
          description="Start a session to work with Po, or add a workspace to work in a folder."
          action={{ label: 'New session', onAction: noop }}
          secondaryAction={{ label: 'Add workspace', onAction: noop }}
        />
      </Section>
      <Section label="panel">
        <EmptyState
          icon={<FolderIcon size={20} />}
          title="No worktrees yet"
          description="A worktree gives a branch its own checkout, so a long change never touches this one."
          action={{ label: 'New worktree', onAction: noop }}
        />
      </Section>
      <Section label="compact">
        <EmptyState
          size="compact"
          icon={<TaskIcon />}
          title="No tasks yet"
          description="Po adds tasks here as it works."
        />
      </Section>
      <Section label="plain, inside a card">
        <Panel>
          <PanelHeader>Calendar</PanelHeader>
          <EmptyState
            size="compact"
            surface="plain"
            title="Nothing scheduled"
            description="Events you schedule show up here."
          />
        </Panel>
      </Section>
      <Section label="inline, under an activity header">
        <Panel>
          <PanelHeader>Tasks</PanelHeader>
          <EmptyState size="inline" title="No tasks yet" description="Po adds tasks here as it works." />
        </Panel>
      </Section>
    </Frame>
  ),
};

export const WithGuidanceAndActions = {
  render: () => (
    <Frame>
      <Section label="primary only">
        <EmptyState
          icon={<MessageIcon size={20} />}
          title="No workflow runs yet"
          description="Launch a workflow to run a set of steps on its own."
          action={{ label: 'Launch workflow', onAction: noop }}
        />
      </Section>
      <Section label="no match, clear the filter">
        <EmptyState
          icon={<SearchIcon size={20} />}
          title="Nothing matches “deploy”"
          description="Try another word, or clear the search to see every run."
          secondaryAction={{ label: 'Clear search', onAction: noop }}
        />
      </Section>
      <Section label="compact, with a quiet action">
        <EmptyState
          size="compact"
          icon={<MessageIcon />}
          title="No sessions yet"
          description="Start a session to work with Po. No workspace needed."
          action={{ label: 'New session', onAction: noop }}
        />
      </Section>
    </Frame>
  ),
};

export const ErrorTone = {
  render: () => (
    <Frame>
      <Section label="panel">
        <EmptyState
          tone="error"
          icon={<AlertIcon size={20} />}
          title="Could not load this workspace"
          description="Po lost the connection to its host. It will try again on its own."
          action={{ label: 'Try again', onAction: noop }}
          secondaryAction={{ label: 'Show sessions', onAction: noop }}
        />
      </Section>
      <Section label="compact">
        <EmptyState
          size="compact"
          tone="error"
          icon={<AlertIcon />}
          title="Metrics are unavailable"
          description="The log query failed."
          action={{ label: 'Try again', onAction: noop }}
        />
      </Section>
    </Frame>
  ),
};

/** Same situations and copy as the web `States` story. Only a real failure is red. */
export const States = {
  render: () => (
    <Frame>
      <Section label="loading">
        <LoadingState label="Reading this file" />
      </Section>
      <Section label="empty">
        <EmptyState
          icon={<FolderIcon size={20} />}
          title="No files yet"
          description="Files Po makes for you show up here."
        />
      </Section>
      <Section label="folder">
        <EmptyState
          icon={<FolderIcon size={20} />}
          title="This is a folder"
          description="settings-directory-approved holds 10 files."
          action={{ label: 'Show files', onAction: noop }}
        />
      </Section>
      <Section label="missing">
        <EmptyState
          icon={<FileIcon size={20} />}
          title="File not found"
          description="Po could not find brief.md. It may have been moved or renamed."
          secondaryAction={{ label: 'Show artifacts', onAction: noop }}
        />
      </Section>
      <Section label="offline">
        <EmptyState
          icon={<MonitorIcon size={20} />}
          title="Studio Mac is offline"
          description="This file lives on Studio Mac. It opens again when the computer reconnects."
          secondaryAction={{ label: 'Reconnect', onAction: noop }}
        />
      </Section>
      <Section label="permission">
        <EmptyState
          icon={<LockIcon size={20} />}
          title="This file belongs to another workspace"
          description="Open it from that workspace to see it."
        />
      </Section>
      <Section label="unsupported">
        <EmptyState
          icon={<FileIcon size={20} />}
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
    </Frame>
  ),
};

/** A failed or offline refresh keeps what the person already sees and says so beside it. */
export const RetainedContent = {
  render: () => (
    <Frame>
      <Section label="offline, showing the last copy">
        <InfoStrip message="Studio Mac is offline. Showing the files from 2 minutes ago." />
        <Panel>
          <PanelHeader>Artifacts</PanelHeader>
          <Text style={styles.row}>brief.md</Text>
          <Text style={styles.row}>findings.md</Text>
        </Panel>
      </Section>
      <Section label="refresh failed, content kept">
        <Panel>
          <PanelHeader>Artifacts</PanelHeader>
          <EmptyState
            size="compact"
            surface="plain"
            tone="error"
            title="Couldn't refresh the file list"
            description="These are the files Po saw last."
            action={{ label: 'Try again', onAction: noop }}
          />
          <Text style={styles.row}>brief.md</Text>
          <Text style={styles.row}>findings.md</Text>
        </Panel>
      </Section>
    </Frame>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  row: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.text,
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(1),
  },
}));
