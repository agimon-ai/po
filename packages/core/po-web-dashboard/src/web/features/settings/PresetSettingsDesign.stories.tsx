import {
  ArrowLeftIcon,
  Badge,
  BellIcon,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  GlobeIcon,
  GridIcon,
  ImageIcon,
  KebabIcon,
  NavTab,
  PaletteIcon,
  PuzzleIcon,
  SectionLabel,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
  SlidersIcon,
  SparklesIcon,
} from '@agimon-ai/po-web-components';
import type { ComponentType, ReactNode } from 'react';

import { StoryFrame } from '../../components/Story.fixture.tsx';

/**
 * Design target for renaming Settings > Plugins to Presets, and the new Plugins page beside it.
 *
 * A preset comes from presets.yaml: an ordered set of layers, each a bundle of Po plugins
 * (packages), on top of the Po plugins every preset includes. The Codex and Claude Code plugins
 * move to their own Plugins page, owned by po-domain (`Domain/Settings/Plugins`); this story only
 * shows where it sits in the menu. Fixtures mirror .po/presets.yaml in this repository.
 */

interface Layer {
  name: string;
  packages: readonly string[];
}

interface Preset {
  name: string;
  description: string;
  layers: readonly string[];
}

const LAYERS: readonly Layer[] = [
  { name: 'team', packages: ['po-team'] },
  { name: 'ask-user', packages: ['po-user-feedback'] },
  { name: 'task', packages: ['po-task'] },
  { name: 'llm', packages: ['po-model-guidance'] },
  { name: 'source-control', packages: ['po-git'] },
  { name: 'design', packages: ['po-style-system'] },
  { name: 'image-gen', packages: ['po-image-gen'] },
  { name: 'web-search', packages: ['po-web-search'] },
  { name: 'browser', packages: ['po-browse'] },
];

const PRESETS: readonly Preset[] = [
  {
    name: 'copilot',
    description:
      'General-purpose coding with delegation, persistent tasks, supervised commands, and structured feedback.',
    layers: ['team', 'ask-user', 'task', 'llm', 'source-control', 'design', 'image-gen', 'web-search', 'browser'],
  },
  {
    name: 'minimal',
    description: 'Lean preset with Team delegation and persistent tasks.',
    layers: ['team', 'task', 'llm'],
  },
  {
    name: 'examples',
    description: 'Layer-free base for the plugin and workflow examples in this repository.',
    layers: [],
  },
];

const DEFAULT_PRESET = 'copilot';

const ALWAYS_INCLUDED: readonly string[] = [
  'po-codemode',
  'po-help',
  'po-goal',
  'po-voice',
  'po-runner',
  'po-read',
  'po-grep',
  'po-edit',
  'po-file-edit',
  'po-autocompact',
  'po-calendar',
  'po-plan',
  'po-author',
  'po-workflow',
  'po-computer-use',
  'po-log',
  'po-mcp',
  'po-prompt',
  'po-style-system',
  'po-lint',
  'po-template-advanced',
  'po-template-elegant',
  'po-sandbox',
];

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
}

function layerPackages(preset: Preset): number {
  return preset.layers.reduce(
    (sum, name) => sum + (LAYERS.find((layer) => layer.name === name)?.packages.length ?? 0),
    0,
  );
}

/** The proposed General menu: Plugins becomes Presets, and the Codex and Claude Code plugins get their own page. */
const MENU: readonly { id: string; label: string; icon: ComponentType<{ className?: string }> }[] = [
  { id: 'providers', label: 'Providers', icon: SparklesIcon },
  { id: 'appearance', label: 'Appearance', icon: PaletteIcon },
  { id: 'notifications', label: 'Notifications', icon: BellIcon },
  { id: 'images', label: 'Images', icon: ImageIcon },
  { id: 'remote', label: 'Remote control', icon: GlobeIcon },
  { id: 'presets', label: 'Presets', icon: GridIcon },
  { id: 'plugins', label: 'Plugins', icon: PuzzleIcon },
];
const FROM_PLUGINS = ['Planning', 'Autocompact', 'Team', 'Voice', 'MCP servers', 'Metrics'];

function ProposedMenu({ active }: { active: string }) {
  return (
    <nav
      aria-label="general settings sections"
      className="flex shrink-0 flex-col gap-5 border-po-border p-3 lg:w-60 lg:border-r"
    >
      <div className="flex flex-col gap-0.5">
        <SectionLabel className="px-3 pb-2">general</SectionLabel>
        {MENU.map(({ id, label, icon: Icon }) => (
          <NavTab
            key={id}
            href="#"
            active={id === active}
            className="min-h-9 min-w-0 gap-2.5 rounded-md px-3 py-2 text-po-text data-[active=true]:text-po-green"
          >
            <Icon className="size-4 shrink-0" />
            <span className="truncate">{label}</span>
          </NavTab>
        ))}
      </div>
      <div className="flex flex-col gap-0.5">
        <SectionLabel className="px-3 pb-2">from plugins</SectionLabel>
        {FROM_PLUGINS.map((label) => (
          <NavTab key={label} href="#" className="min-h-9 min-w-0 gap-2.5 rounded-md px-3 py-2 text-po-text">
            <SlidersIcon className="size-4 shrink-0" />
            <span className="truncate">{label}</span>
          </NavTab>
        ))}
      </div>
    </nav>
  );
}

/** A copy of the settings top bar and rail, as `Web/Settings/Screens design` draws it, with the proposed menu. */
function Screen({ active, children }: { active: string; children: ReactNode }) {
  return (
    <StoryFrame path={`/settings/${active}`} className="h-screen w-screen min-w-0">
      <div className="flex h-full min-w-0 flex-col overflow-hidden bg-po-bg font-sans text-po-text">
        <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-b border-po-border px-6 sm:h-14">
          <h1 className="min-w-0 truncate text-xl font-semibold text-po-hi">Settings</h1>
          <nav aria-label="settings workspace" className="flex items-center gap-1 rounded-lg bg-po-panel p-1">
            <NavTab href="#" active className="min-h-8 justify-center rounded-md px-4">
              General
            </NavTab>
            <NavTab href="#" className="min-h-8 justify-center rounded-md px-4">
              Workspaces
            </NavTab>
          </nav>
          <Button variant="outline" size="sm" className="gap-1.5 justify-self-end">
            <ArrowLeftIcon aria-hidden className="size-3.5" />
            Back to session
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <ProposedMenu active={active} />
          <section className="min-w-0 flex-1 overflow-y-auto px-8 py-10">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">{children}</div>
          </section>
        </div>
      </div>
    </StoryFrame>
  );
}

function PresetRow({ preset, selected }: { preset: Preset; selected: boolean }) {
  const isDefault = preset.name === DEFAULT_PRESET;
  return (
    <SettingsRow asChild className={selected ? 'bg-po-deep' : undefined}>
      <li aria-current={selected ? 'true' : undefined}>
        <SettingsRowText>
          <SettingsRowTitle className="flex items-center gap-2 first-letter:normal-case">
            <span className="font-mono">{preset.name}</span>
            {isDefault ? <Badge tone="green">Default</Badge> : null}
          </SettingsRowTitle>
          <SettingsRowDescription>{preset.description}</SettingsRowDescription>
          <SettingsRowDescription>
            {preset.layers.length > 0
              ? `${plural(preset.layers.length, 'layer')}, ${plural(layerPackages(preset), 'Po plugin')} on top of the ${String(ALWAYS_INCLUDED.length)} always included`
              : `Only the ${String(ALWAYS_INCLUDED.length)} Po plugins every preset includes`}
          </SettingsRowDescription>
        </SettingsRowText>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`Actions for ${preset.name}`}>
              <KebabIcon aria-hidden className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={isDefault}>Make default</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
    </SettingsRow>
  );
}

function PresetsPage({ selected = DEFAULT_PRESET }: { selected?: string }) {
  const preset = PRESETS.find((candidate) => candidate.name === selected) ?? PRESETS[0]!;
  return (
    <SettingsPage>
      <SettingsHeader>
        <SettingsTitle>Presets</SettingsTitle>
        <SettingsDescription>
          A preset is the set of Po plugins a session starts with. A session runs one preset, and new sessions start
          with the default. Presets come from <code className="font-mono">~/.po/presets.yaml</code> and from{' '}
          <code className="font-mono">.po/presets.yaml</code> in a repository.
        </SettingsDescription>
      </SettingsHeader>

      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>Presets</SettingsSectionTitle>
          <span className="text-sm text-po-dim tabular-nums">{plural(PRESETS.length, 'preset')}</span>
        </SettingsSectionHeader>
        <SettingsCard asChild>
          <ul>
            {PRESETS.map((candidate) => (
              <PresetRow key={candidate.name} preset={candidate} selected={candidate.name === preset.name} />
            ))}
          </ul>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>
            In <span className="font-mono">{preset.name}</span>
          </SettingsSectionTitle>
        </SettingsSectionHeader>
        <SettingsSectionDescription>
          Its layers load in this order, each with the Po plugins it bundles.
        </SettingsSectionDescription>
        <SettingsCard asChild>
          <ul>
            {preset.layers.length > 0 ? (
              preset.layers.map((name) => (
                <SettingsRow key={name} asChild>
                  <li>
                    <SettingsRowText>
                      <SettingsRowTitle className="font-mono first-letter:normal-case">{name}</SettingsRowTitle>
                    </SettingsRowText>
                    <span className="flex flex-wrap justify-end gap-1.5">
                      {(LAYERS.find((layer) => layer.name === name)?.packages ?? []).map((pkg) => (
                        <Badge key={pkg} className="font-mono">
                          {pkg}
                        </Badge>
                      ))}
                    </span>
                  </li>
                </SettingsRow>
              ))
            ) : (
              <SettingsRow asChild>
                <li>
                  <SettingsRowText>
                    <SettingsRowTitle>No layers</SettingsRowTitle>
                    <SettingsRowDescription>
                      Sessions on this preset get only the Po plugins every preset includes.
                    </SettingsRowDescription>
                  </SettingsRowText>
                </li>
              </SettingsRow>
            )}
          </ul>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>Always included</SettingsSectionTitle>
          <span className="text-sm text-po-dim tabular-nums">{plural(ALWAYS_INCLUDED.length, 'Po plugin')}</span>
        </SettingsSectionHeader>
        <SettingsSectionDescription>Every preset starts with these.</SettingsSectionDescription>
        <SettingsCard className="p-4">
          <div className="flex flex-wrap gap-1.5">
            {ALWAYS_INCLUDED.map((pkg) => (
              <Badge key={pkg} className="font-mono">
                {pkg}
              </Badge>
            ))}
          </div>
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}

const meta = { title: 'Web/Settings/Presets design', component: PresetsPage, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = {
  render: () => (
    <Screen active="presets">
      <PresetsPage />
    </Screen>
  ),
};

export const MinimalSelected = {
  render: () => (
    <Screen active="presets">
      <PresetsPage selected="minimal" />
    </Screen>
  ),
};

export const LayerFree = {
  render: () => (
    <Screen active="presets">
      <PresetsPage selected="examples" />
    </Screen>
  ),
};
