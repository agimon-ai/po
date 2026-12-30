import {
  PuzzleIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BellIcon,
  Button,
  CheckIcon,
  ChevronDownIcon,
  EmptyState,
  FolderIcon,
  ImageIcon,
  Input,
  LanguagesIcon,
  MicIcon,
  MonitorIcon,
  PaletteIcon,
  SearchIcon,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
  SparklesIcon,
  Switch,
  UserIcon,
} from '@agimon-ai/po-web-components';
import { settingsDirectoryFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useStore } from '@tanstack/react-store';
import { useRef, useState, type ComponentType, type ReactNode } from 'react';

import { StoryFrame, storyTheme, STORY_WORKSPACE_ID } from '../../components/Story.fixture.tsx';
import { dashboardStateFor, resetDashboardState } from '../../stores/dashboardStateStore.ts';
import { themeStore } from '../../stores/themeStore.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { ImageSettings } from './ImageSettings.tsx';
import { NotificationSettings } from './NotificationSettings.tsx';
import { PresetSettings } from './PresetSettings.tsx';
import { ProviderSettings } from './ProviderSettings.tsx';
import { RepositorySettings } from './RepositorySettings.tsx';
import { repository, repositorySettings, seedSettingsStory } from './settings.fixture.ts';

type DirectoryItem = ReturnType<typeof settingsDirectoryFixture>[number]['items'][number];
const browseGroups = settingsDirectoryFixture('web');
const browseItems = browseGroups.flatMap((group) => group.items);
const installedPlugins = settingsDirectoryFixture('web', 'plugins')
  .flatMap((group) => group.items)
  .filter((item) => item.id === 'image-gen' || item.id === 'agent-models');
const workspace = { ...repository, name: 'sample-site' };

/*
 * Stage A target (Option B): four quiet scope groups. Story-only data; production menus come from
 * settingsSections.ts in Stage B.
 */
type Icon = ComponentType<{ className?: string }>;
const OPTION_B: { id: string; label: string; items: { id: string; label: string; Icon: Icon; detail: string }[] }[] = [
  {
    id: 'global',
    label: 'Global',
    items: [{ id: 'global', label: 'Account & preferences', Icon: UserIcon, detail: 'Shared by all your computers.' }],
  },
  {
    id: 'host',
    label: 'Host',
    items: [
      { id: 'providers', label: 'Providers', Icon: SparklesIcon, detail: 'Connect the accounts Po uses for models.' },
      {
        id: 'extensions',
        label: 'Plugins',
        Icon: PuzzleIcon,
        detail: 'Presets, and the Codex and Claude plugins sessions can load.',
      },
      {
        id: 'devices',
        label: 'Connected devices',
        Icon: MonitorIcon,
        detail: 'Device names and where voice is active.',
      },
      { id: 'images', label: 'Images', Icon: ImageIcon, detail: 'Resize pictures before sending them to a model.' },
      { id: 'voice', label: 'Voice', Icon: MicIcon, detail: 'How Po listens and talks on this computer.' },
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    items: [
      { id: 'defaults', label: 'Workspaces', Icon: FolderIcon, detail: 'What new sessions in a folder start with.' },
    ],
  },
  {
    id: 'device',
    label: 'This browser',
    items: [
      { id: 'appearance', label: 'Appearance', Icon: PaletteIcon, detail: 'Theme, background and layout.' },
      { id: 'language', label: 'Language', Icon: LanguagesIcon, detail: 'The language Po uses in this browser.' },
      { id: 'notifications', label: 'Notifications', Icon: BellIcon, detail: 'Session alerts in this browser.' },
    ],
  },
];
const optionBItem = (id: string, label: string, detail: string, group: string): DirectoryItem =>
  browseItems.find((item) => item.id === id) ?? { id, label, detail, path: `${group} › ${label}` };

/** A quiet scope cue beside a heading: muted, never a badge. */
function ScopeCue({ children }: { children: ReactNode }) {
  return <span className="text-sm font-normal text-po-dim">· {children}</span>;
}

function ChoiceCard({
  title,
  detail,
  selected,
  preview,
}: {
  title: string;
  detail: string;
  selected?: boolean;
  preview?: ReactNode;
}) {
  return (
    <div
      data-selected={selected}
      className="flex w-64 flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-3 data-[selected=true]:border-po-edge-green data-[selected=true]:bg-po-tint-green"
    >
      {preview}
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-col">
          <span className="text-base font-medium text-po-hi">{title}</span>
          <span className="text-sm text-po-dim">{detail}</span>
        </div>
        {selected ? <CheckIcon aria-label="Selected" className="size-4 text-po-green" /> : null}
      </div>
    </div>
  );
}

/** Stage A target: Appearance stays one page; each section names where it is saved. No authoring copy. */
function AppearanceTarget() {
  return (
    <SettingsPage>
      <SettingsHeader>
        <p className="text-sm text-po-dim">
          Appearance · Theme stays on this browser; background and layout follow the scope shown
        </p>
        <SettingsTitle>Appearance</SettingsTitle>
        <SettingsDescription>Choose how Po looks and which layout it opens with.</SettingsDescription>
      </SettingsHeader>
      <section className="flex flex-col gap-2" aria-labelledby="target-theme">
        <h3 id="target-theme" className="text-lg font-semibold text-po-hi">
          Theme <ScopeCue>This browser</ScopeCue>
        </h3>
        <p className="text-sm text-po-dim">Applies straight away and stays remembered in this browser.</p>
        <div className="flex flex-wrap gap-3">
          <ChoiceCard
            title="Po Bloom (light)"
            detail="Light"
            selected
            preview={<div style={storyTheme('light')} className="h-20 rounded-md border border-po-border bg-po-bg" />}
          />
          <ChoiceCard title="Po Nord (dark)" detail="Dark" />
        </div>
      </section>
      <section className="flex flex-col gap-2" aria-labelledby="target-background">
        <h3 id="target-background" className="text-lg font-semibold text-po-hi">
          Background <ScopeCue>Host (Studio Mac)</ScopeCue>
        </h3>
        <p className="text-sm text-po-dim">What Po shows behind every layout on Studio Mac.</p>
        <ChoiceCard
          title="Plain"
          detail="Just the theme colour."
          selected
          preview={<div className="h-20 rounded-md border border-po-border bg-po-bg" />}
        />
      </section>
      <section className="flex flex-col gap-2" aria-labelledby="target-layout">
        <h3 id="target-layout" className="text-lg font-semibold text-po-hi">
          Layout <ScopeCue>Host or Workspace</ScopeCue>
        </h3>
        <div className="flex items-center gap-3">
          <span className="text-sm text-po-dim">Applies to</span>
          <Button variant="outline" size="sm" className="w-52 justify-between">
            Studio Mac (default)
            <ChevronDownIcon aria-hidden className="size-4" />
          </Button>
        </div>
        <div className="flex flex-wrap gap-3">
          <ChoiceCard title="Elegant" detail="Clean focused chat" selected />
          <ChoiceCard title="Desktop" detail="Split workspace view" />
          <ChoiceCard title="Advanced" detail="Power toolbar and logs" />
        </div>
      </section>
    </SettingsPage>
  );
}

function DefaultRow({
  label,
  origin,
  detail,
  overridden,
  children,
}: {
  label: string;
  origin?: string;
  detail: string;
  overridden?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-overridden={overridden}
      className="flex flex-wrap items-center justify-between gap-3 border-b border-po-border-soft px-5 py-4 last:border-b-0 data-[overridden=true]:border-l-2 data-[overridden=true]:border-l-po-green"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-base font-semibold text-po-hi">
          {label} {origin ? <span className="ml-1 text-sm font-normal text-po-dim">{origin}</span> : null}
          {overridden ? (
            <Button variant="ghost" size="xs" className="ml-1 text-po-dim">
              Reset
            </Button>
          ) : null}
        </span>
        <span className="text-sm text-po-dim">{detail}</span>
      </div>
      {children}
    </div>
  );
}

function InheritSelect({ value }: { value: string }) {
  return (
    <Button variant="outline" size="sm" className="w-52 justify-between">
      Inherit ({value})
      <ChevronDownIcon aria-hidden className="size-4" />
    </Button>
  );
}

/** Stage A target: workspace defaults show where each value comes from; only overrides carry the green bar. */
function DefaultsTarget() {
  return (
    <SettingsPage>
      <SettingsHeader>
        <p className="text-sm text-po-dim">Workspace · Overrides Studio Mac and Global for this folder</p>
        <SettingsTitle>Workspace defaults</SettingsTitle>
        <SettingsDescription>
          What a new session in sample-site starts with. Sessions already open keep what they have.
        </SettingsDescription>
      </SettingsHeader>
      <div className="rounded-lg border border-po-border bg-po-panel">
        <DefaultRow label="Preset" origin="From Studio Mac" detail="Interactive development">
          <InheritSelect value="copilot" />
        </DefaultRow>
        <DefaultRow
          label="Voice language"
          origin="From Global"
          detail="Spoken and transcription language for sessions here."
        >
          <InheritSelect value="English" />
        </DefaultRow>
        <DefaultRow label="Domains" overridden detail="The capability sets a new session in this workspace loads.">
          <div className="flex basis-full gap-2">
            {['development', 'testing'].map((domain) => (
              <span
                key={domain}
                className="inline-flex items-center gap-1 rounded-full border border-po-edge-green bg-po-tint-green px-3 py-1 text-sm text-po-green"
              >
                <CheckIcon aria-hidden className="size-3.5" />
                {domain}
              </span>
            ))}
          </div>
        </DefaultRow>
        <DefaultRow
          label="Profile"
          origin="From Studio Mac"
          detail="The persona a new session in this workspace starts with."
        >
          <InheritSelect value="ponytail" />
        </DefaultRow>
      </div>
      <div className="flex items-center gap-3">
        <Button variant="primary">Save defaults</Button>
        <span className="text-sm text-po-yellow">1 unsaved change</span>
      </div>
      <section className="flex flex-col gap-2" aria-labelledby="target-where">
        <h3 id="target-where" className="text-lg font-semibold text-po-hi">
          Where sessions run
        </h3>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-po-border bg-po-panel px-5 py-4">
          <div className="flex flex-col gap-1">
            <span className="text-base font-semibold text-po-hi">Run in container</span>
            <span className="text-sm text-po-dim">
              New sessions run inside a container on Studio Mac. Credentials stay on the host.
            </span>
          </div>
          <Switch aria-label="Run in container" />
        </div>
      </section>
      <p className="text-sm text-po-dim">
        Computer-wide settings like Browser control apply to all of Studio Mac.{' '}
        <a href="#edit-on-host" className="text-po-green">
          Edit on Studio Mac →
        </a>
      </p>
    </SettingsPage>
  );
}

function ResultChoice({ item, onOpen }: { item: DirectoryItem; onOpen: (item: DirectoryItem) => void }) {
  return (
    <Button
      variant="ghost"
      disabled={item.disabled}
      className="h-auto w-full justify-start whitespace-normal rounded-md border border-po-border px-4 py-3 text-left"
      onClick={() => onOpen(item)}
    >
      <span className="flex min-w-0 flex-col gap-1">
        <span className="font-medium text-po-hi">{item.label}</span>
        <span className="text-sm font-normal text-po-text">{item.detail}</span>
        <span className="text-sm font-normal text-po-dim">{item.path}</span>
        {item.reason ? <span className="text-sm font-normal text-po-text">{item.reason}</span> : null}
      </span>
    </Button>
  );
}

function Destination({ item, onOpen }: { item: DirectoryItem; onOpen: (item: DirectoryItem) => void }) {
  const appearance = <AppearanceSettings />;
  if (item.id === 'appearance') return <AppearanceTarget />;
  if (item.id === 'defaults') return <DefaultsTarget />;
  const pages = {
    appearance,
    layout: appearance,
    'workspace-layout': appearance,
    notifications: <NotificationSettings />,
    providers: <ProviderSettings />,
    presets: <PresetSettings />,
    images: <ImageSettings />,
    defaults: <RepositorySettings repository={workspace} containerSection={<></>} />,
  };
  const page = pages[item.id as keyof typeof pages];
  if (page)
    return (
      <>
        <p className="text-sm text-po-dim">{item.path}</p>
        {page}
      </>
    );
  return (
    <SettingsPage>
      <SettingsHeader>
        <p className="text-sm text-po-dim">{item.path}</p>
        <SettingsTitle>{item.label}</SettingsTitle>
        <SettingsDescription>{item.detail}</SettingsDescription>
        {item.reason ? <p className="text-sm text-po-text">{item.reason}</p> : null}
      </SettingsHeader>
      {item.id === 'plugins' ? (
        <ul className="space-y-2" aria-label="Installed fixture plugins">
          {installedPlugins.map((plugin) => (
            <li key={plugin.id}>
              <ResultChoice item={plugin} onOpen={onOpen} />
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-sm text-po-dim">Illustrative landing preview</p>
    </SettingsPage>
  );
}

function Directory({ initialQuery = '', initialDestination }: { initialQuery?: string; initialDestination?: string }) {
  const dark = useStore(themeStore, (state) => state.name === 'po-nord-dark');
  const [query, setQuery] = useState(initialQuery);
  const [trail, setTrail] = useState<DirectoryItem[]>(() =>
    browseItems.filter((item) => item.id === initialDestination),
  );
  const searchRef = useRef<HTMLInputElement>(null);
  const destinationRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLUListElement>(null);
  const selected = trail.at(-1);
  const searching = query.trim().length > 0;
  const results = settingsDirectoryFixture('web', query).flatMap((group) => group.items);
  const appearance = browseItems.find((item) => item.id === 'appearance');
  const open = (item: DirectoryItem, nested = false) => {
    if (item.disabled) return;
    setTrail((current) => (nested ? [...current, item] : [item]));
    requestAnimationFrame(() => {
      const destination = destinationRef.current;
      const scope = item.id.endsWith('layout')
        ? destination?.querySelector<HTMLElement>('[data-testid="template-scope"]')
        : null;
      (scope ?? destination)?.focus();
    });
  };
  const back = () => {
    setTrail((current) => current.slice(0, -1));
    requestAnimationFrame(() => {
      if (trail.length > 1) destinationRef.current?.focus();
      else searchRef.current?.focus();
    });
  };
  const clearSearch = () => {
    setQuery('');
    setTrail([]);
    searchRef.current?.focus();
  };
  return (
    <div
      style={storyTheme(dark ? 'dark' : 'light')}
      className="flex h-screen min-w-0 flex-col bg-po-bg font-sans text-po-text"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-po-border px-4 py-3 sm:px-6">
        <h1 className="text-2xl font-semibold text-po-hi">Settings</h1>
        <div className="w-full space-y-1 sm:w-80">
          <label htmlFor="settings-directory-search" className="text-sm font-medium text-po-hi">
            Search settings
          </label>
          <Input
            ref={searchRef}
            id="settings-directory-search"
            type="search"
            value={query}
            placeholder="Try dark mode or API key"
            className="w-full"
            onKeyDown={(event) => {
              if (event.key === 'Escape') clearSearch();
              if (searching && (event.key === 'Enter' || event.key === 'ArrowDown')) {
                event.preventDefault();
                resultsRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
              }
            }}
            onChange={(event) => {
              setQuery(event.target.value);
              setTrail([]);
            }}
          />
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <nav
          aria-label="Settings destinations"
          data-collapsed={searching || Boolean(selected)}
          className="flex w-full shrink-0 flex-col overflow-y-auto border-po-border bg-po-rail p-3 max-lg:data-[collapsed=true]:hidden lg:w-64 lg:border-r"
        >
          <div className="flex flex-1 flex-col gap-3">
            {OPTION_B.map((group) => (
              <section key={group.id} aria-labelledby={`directory-${group.id}`}>
                <div className="flex items-center justify-between px-2 py-1">
                  <h2 id={`directory-${group.id}`} className="text-sm font-medium text-po-dim">
                    {group.label}
                  </h2>
                  {group.id === 'host' ? (
                    <Button variant="ghost" size="xs" className="gap-1 rounded-full bg-po-panel text-po-text">
                      <span aria-hidden className="size-1.5 rounded-full bg-po-green" />
                      Studio Mac
                      <ChevronDownIcon aria-hidden className="size-3" />
                    </Button>
                  ) : null}
                </div>
                <ul>
                  {group.items.map(({ id, label, Icon, detail }) => (
                    <li key={id}>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-current={
                          selected?.id === id || (!selected && !searching && id === 'appearance') ? 'page' : undefined
                        }
                        className="h-8 w-full justify-start gap-2 text-left aria-[current=page]:bg-po-tint-green"
                        onClick={() => open(optionBItem(id, label, detail, group.label))}
                      >
                        <Icon aria-hidden className="size-4 text-po-dim" />
                        {label}
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
          <p className="mt-4 border-t border-po-border-soft px-2 pt-3 text-sm text-po-dim">
            Settings for other plugins are in{' '}
            <a href="#plugins" className="inline-flex items-center gap-0.5 text-po-green">
              Plugins
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </a>
          </p>
        </nav>
        <main
          data-collapsed={!searching && !selected}
          className="min-w-0 flex-1 overflow-y-auto px-4 py-6 max-lg:data-[collapsed=true]:hidden sm:px-8"
        >
          <div className="mx-auto flex max-w-3xl flex-col gap-5">
            {selected ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={back}
                  className="sticky top-0 z-10 self-start gap-2 bg-po-bg"
                >
                  <ArrowLeftIcon aria-hidden className="size-4" />
                  {trail.length > 1 ? 'Back to plugins' : searching ? 'Back to results' : 'Back to settings'}
                </Button>
                <div
                  ref={destinationRef}
                  tabIndex={-1}
                  aria-label={`${selected.label} destination`}
                  className="flex flex-col gap-5"
                >
                  <Destination key={selected.id} item={selected} onOpen={(item) => open(item, true)} />
                </div>
              </>
            ) : searching ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <h2 role="status" className="text-lg font-semibold text-po-hi">
                    {results.length} {results.length === 1 ? 'result' : 'results'}
                  </h2>
                  {results.length > 0 ? (
                    <Button size="sm" variant="ghost" onClick={clearSearch}>
                      Clear search
                    </Button>
                  ) : null}
                </div>
                {results.length ? (
                  <ul ref={resultsRef} className="space-y-2" aria-label="Settings search results">
                    {results.map((item) => (
                      <li key={item.id}>
                        <ResultChoice item={item} onOpen={open} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState
                    icon={<SearchIcon aria-hidden className="size-5" />}
                    title="No matching settings"
                    description="Try a shorter phrase, or clear your search to see all settings."
                    action={{ label: 'Clear search', onAction: clearSearch }}
                  />
                )}
              </>
            ) : appearance ? (
              <Destination item={appearance} onOpen={open} />
            ) : null}
          </div>
        </main>
      </div>
    </div>
  );
}

/** Seed once per story mount, never while the directory query changes. Requests fail closed. */
function SettingsDirectoryStory({ dark, ...props }: Parameters<typeof Directory>[0] & { dark?: boolean }) {
  const [content] = useState(() => {
    resetDashboardState();
    themeStore.setState(() => ({ name: dark ? 'po-nord-dark' : 'po-one-light' }));
    seedSettingsStory();
    dashboardStateFor(`${JSON.stringify(['repository', workspace.id])}/view`, {
      ...repositorySettings,
      repository: workspace,
    });
    dashboardStateFor(JSON.stringify(['workspace-instructions', STORY_WORKSPACE_ID]), {
      value: 'Ask before pushing changes.',
      loaded: true,
      saving: false,
      error: '',
    });
    return <Directory {...props} />;
  });
  return <StoryFrame className="h-screen w-screen">{content}</StoryFrame>;
}

export const meta = {
  title: 'Web/Settings/Directory',
  component: SettingsDirectoryStory,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = { render: () => <SettingsDirectoryStory /> };
export const SearchDefaults = { render: () => <SettingsDirectoryStory initialQuery="new session defaults" /> };
export const SearchPlugin = { render: () => <SettingsDirectoryStory initialQuery="image" /> };
export const NoMatches = { render: () => <SettingsDirectoryStory initialQuery="no matching setting" /> };
export const Dark = { render: () => <SettingsDirectoryStory dark /> };
export const WorkspaceDestination = {
  render: () => <SettingsDirectoryStory initialQuery="new session defaults" initialDestination="defaults" />,
};
