import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  ArrowLeftIcon,
  Button,
  NavTab,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import { type CSSProperties, useState } from 'react';

import { STORY_WORKSPACE_ID, StoryFrame } from '../../components/Story.fixture.tsx';
import type { SandboxProviderSummary } from '../../lib/hubApi.ts';
import { resetDashboardState } from '../../stores/dashboardStateStore.ts';
import type { RunInContainerState, RunningContainerSession } from '../../stores/runInContainerStore.ts';
import { RepositorySettings } from './RepositorySettings.tsx';
import { RunInContainerView } from './RunInContainerSection.tsx';
import { repository, seedSettingsStory } from './settings.fixture.ts';
import { SettingsMenu } from './SettingsMenu.tsx';

/**
 * Design target for the per-workspace "Run in a sandbox" switch, drawn on the
 * workspace Defaults page with the real menu and Defaults card. The switch is
 * the real RunInContainerView, placed by the real RepositorySettings and fed
 * fixture props: nothing here calls the hub, and runtime code must not import
 * it. The connected RunInContainerSection reads GET /api/sandboxes and sends
 * PATCH /api/workspaces/:id {sandbox: <provider id> | null} behind step-up
 * (settings.write).
 */

type Scheme = 'light' | 'dark';

/** The two shipped themes by id; Po Nord is the dark one. */
function themed(scheme: Scheme): CSSProperties {
  const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
  return (theme ? { ...themeCssVariables(theme), colorScheme: scheme } : {}) as CSSProperties;
}

/** The off dialog with running sessions versus with none; the real View takes the list as a prop. */
type ConfirmDialog = 'on' | 'off' | 'off-idle' | undefined;

/** Fixture statuses, as the approved design shows them; the Section derives real ones from the session list. */
const RUNNING_SESSIONS: readonly RunningContainerSession[] = [
  { id: 'story-running-1', name: 'Review component stories', status: 'Working' },
  { id: 'story-running-2', name: 'Fix the flaky gateway test', status: 'Waiting for you' },
];

/** The three backends a macOS host registers, by priority; Docker is stopped here. */
const PROVIDERS: readonly SandboxProviderSummary[] = [
  { id: 'system', label: 'This computer (system sandbox)', priority: 10, available: true },
  { id: 'unkernel', label: 'Lightweight VM (unkernel)', priority: 20, available: true },
  {
    id: 'container',
    label: 'Container (Docker)',
    priority: 30,
    available: false,
    reason: 'Docker is installed but not running.',
  },
];

function seed(): void {
  resetDashboardState();
  seedSettingsStory();
}

interface WorkspaceViewProps {
  state: RunInContainerState;
  dialog?: ConfirmDialog;
  scheme?: Scheme;
  providers?: readonly SandboxProviderSummary[];
  selected?: string;
  current?: string;
  onCheckedChange?: (checked: boolean) => void;
  onRetry?: () => void;
  onCancel?: () => void;
  onConfirm?: () => void;
}

const FRAME_PATH = '/settings/repositories';

/** Story copy of the settings top bar and repository bar; the real ones have their own stories. */
function WorkspaceView({
  state,
  dialog,
  scheme = 'light',
  providers,
  selected,
  current,
  onCheckedChange = () => undefined,
  onRetry = () => undefined,
  onCancel = () => undefined,
  onConfirm = () => undefined,
}: WorkspaceViewProps) {
  return (
    <div
      style={themed(scheme)}
      className="flex h-full min-w-0 flex-col overflow-hidden bg-po-bg font-sans text-po-text"
    >
      <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 border-b border-po-border px-3 py-2 sm:h-14 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:px-6 sm:py-0">
        <h1 className="order-1 min-w-0 truncate text-xl font-semibold text-po-hi sm:order-none">Settings</h1>
        <nav
          aria-label="settings workspace"
          className="order-3 col-span-2 flex w-full items-center gap-1 rounded-lg bg-po-panel p-1 sm:order-none sm:col-span-1 sm:w-auto"
        >
          <NavTab href="#" className="min-h-8 flex-1 justify-center rounded-md px-4 sm:flex-none">
            General
          </NavTab>
          <NavTab href="#" active className="min-h-8 flex-1 justify-center rounded-md px-4 sm:flex-none">
            Workspaces
          </NavTab>
        </nav>
        <Button variant="outline" size="sm" className="order-2 gap-1.5 sm:order-none sm:justify-self-end">
          <ArrowLeftIcon aria-hidden className="size-3.5" />
          <span className="sm:hidden">Back</span>
          <span className="hidden sm:inline">Back to session</span>
        </Button>
      </header>
      <div className="flex min-w-0 shrink-0 items-center gap-3 border-b border-po-border-soft px-3 py-2.5 sm:px-5 lg:px-6">
        <Select value={STORY_WORKSPACE_ID}>
          <SelectTrigger aria-label="Repository" className="w-48 shrink-0 text-sm font-medium sm:w-60">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={STORY_WORKSPACE_ID}>{repository.name}</SelectItem>
          </SelectContent>
        </Select>
        <span className="min-w-0 flex-1 truncate font-mono text-sm text-po-dim">{repository.path}</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <SettingsMenu active="repositories" workspace="repository" repositoryId={STORY_WORKSPACE_ID} />
        <section className="min-w-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5 sm:py-5 lg:px-8">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-10">
            <RepositorySettings
              repository={repository}
              containerSection={
                <RunInContainerView
                  workspaceName={repository.name}
                  state={state}
                  dialog={dialog === 'off-idle' ? 'off' : dialog}
                  runningSessions={dialog === 'off' ? RUNNING_SESSIONS : []}
                  providers={providers}
                  selected={selected}
                  current={current}
                  onCheckedChange={onCheckedChange}
                  onRetry={onRetry}
                  onCancel={onCancel}
                  onConfirm={onConfirm}
                />
              }
            />
          </div>
        </section>
      </div>
    </div>
  );
}

/** StoryFrame keeps its first children, so state lives inside the frame rather than around it. */
function WorkspaceScreen(props: WorkspaceViewProps) {
  return (
    <StoryFrame path={FRAME_PATH} className="h-screen w-screen min-w-0">
      <WorkspaceView {...props} />
    </StoryFrame>
  );
}

/** Walks the switch through both confirmations with local state only, for keyboard and focus review. */
function InteractiveView() {
  const [state, setState] = useState<RunInContainerState>({ kind: 'off' });
  const [dialog, setDialog] = useState<ConfirmDialog>(undefined);
  return (
    <WorkspaceView
      state={state}
      dialog={dialog}
      onCheckedChange={(checked) => setDialog(checked ? 'on' : 'off')}
      onRetry={() => setState({ kind: 'off' })}
      onCancel={() => setDialog(undefined)}
      onConfirm={() => {
        setState({ kind: dialog === 'on' ? 'on' : 'off' });
        setDialog(undefined);
      }}
    />
  );
}

const meta = {
  title: 'Web/Settings/Run in container design',
  component: WorkspaceScreen,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => {
    seed();
    return (
      <StoryFrame path={FRAME_PATH} className="h-screen w-screen min-w-0">
        <InteractiveView />
      </StoryFrame>
    );
  },
};
export const Off = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'off' }} />;
  },
};
export const OffDark = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'off' }} scheme="dark" />;
  },
};
export const On = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on' }} />;
  },
};
export const OnDark = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on' }} scheme="dark" />;
  },
};
const DOCKER_STOPPED = 'Docker is installed but not running. Start Docker, then wait for Po to check again.';
export const UnavailableDockerNotRunning = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'unavailable', reason: DOCKER_STOPPED }} />;
  },
};
export const UnavailableRuntimeMissing = {
  render: () => {
    seed();
    return (
      <WorkspaceScreen
        state={{
          kind: 'unavailable',
          reason: 'The container runtime is not installed. Turn on Help mode and ask Po to set up the sandbox runtime.',
        }}
      />
    );
  },
};
export const UnavailableDark = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'unavailable', reason: DOCKER_STOPPED }} scheme="dark" />;
  },
};
export const ConfirmOn = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'off' }} dialog="on" />;
  },
};
export const ConfirmOffWithRunningSessions = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on' }} dialog="off" />;
  },
};
export const ConfirmOffNoSessions = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on' }} dialog="off-idle" />;
  },
};
export const OnButUnavailable = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on-unavailable', reason: DOCKER_STOPPED }} />;
  },
};
export const OnButUnavailableDark = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on-unavailable', reason: DOCKER_STOPPED }} scheme="dark" />;
  },
};
export const Starting = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'starting' }} />;
  },
};
export const Stopping = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'stopping' }} />;
  },
};
const ERROR_MESSAGE = 'The sandbox could not start. Docker said: the image could not be downloaded.';
export const Failed = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'error', message: ERROR_MESSAGE }} />;
  },
};
export const FailedDark = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'error', message: ERROR_MESSAGE }} scheme="dark" />;
  },
};
export const MultipleBackends = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'off' }} providers={PROVIDERS} selected="unkernel" />;
  },
};
export const MultipleBackendsUnavailablePick = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'off' }} providers={PROVIDERS} selected="container" scheme="dark" />;
  },
};
export const MultipleBackendsOn = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on' }} providers={PROVIDERS} current="system" />;
  },
};
export const ConfirmOffFromContainer = {
  render: () => {
    seed();
    return <WorkspaceScreen state={{ kind: 'on' }} dialog="off-idle" current="container" />;
  },
};
