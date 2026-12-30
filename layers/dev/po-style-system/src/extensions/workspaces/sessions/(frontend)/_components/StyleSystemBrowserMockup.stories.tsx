/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`. Design target for the style system tab
 * (direction D): it lives in a tab pane, so nothing sits beside the preview.
 * With nothing chosen the tab is a filterable catalog. With a story open, row
 * one browses (back, component, folder, tags), row two renders (story,
 * project, theme, status, Refresh, More), the preview owns the rest and the
 * footer hands marking to Author. Presentation only; the shipped browser is
 * StyleSystemBrowser.stories.tsx, and the preview is a fixture standing in for
 * the built story.
 */
import {
  ArrowLeftIcon,
  Button,
  cn,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  KebabIcon,
  RefreshIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { PREVIEW_THEMES } from '../../../../../constants/previewThemes';
import { Combobox } from './Combobox';

type MockState = 'built' | 'nothing' | 'discovering' | 'unsaved' | 'issues';

const BUTTON = 'packages/core/po-web-components/src/components/Button.stories.tsx';
const noop = () => undefined;
const target = 'min-h-11 [@media(pointer:fine)]:min-h-8';
const iconTarget = 'min-h-11 min-w-11 [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8';

const components = [
  { value: BUTTON, label: 'Components/Button', detail: BUTTON },
  {
    value: 'packages/core/po-web-components/src/components/Badge.stories.tsx',
    label: 'Components/Badge',
    detail: 'packages/core/po-web-components/src/components/Badge.stories.tsx',
  },
  {
    value: 'layers/dev/po-style-system/src/Combobox.stories.tsx',
    label: 'StyleSystem/Combobox',
    detail: 'layers/dev/po-style-system/src/Combobox.stories.tsx',
  },
];
const groups = [
  { group: 'Components', items: components.slice(0, 2) },
  { group: 'StyleSystem', items: components.slice(2) },
];
const folders = [
  { value: '', label: 'All folders', detail: '24 components' },
  { value: 'packages/core/po-web-components', label: 'packages/core/po-web-components', detail: '18 components' },
  { value: 'layers/dev/po-style-system', label: 'layers/dev/po-style-system', detail: '3 components' },
  { value: 'apps/studio', label: 'apps/studio', detail: '1 component' },
];
const tags = [
  { value: '', label: 'Any tag' },
  { value: 'style-system', label: 'style-system' },
  { value: 'mockup', label: 'mockup' },
  { value: 'native', label: 'native' },
];
const projects = [
  { value: 'apps/dashboard', label: 'apps/dashboard' },
  { value: 'packages/core/po-web-components', label: 'packages/core/po-web-components' },
];
const issues = [
  { path: 'apps/broken/style-system.config.yaml', message: 'Unknown preset: missing' },
  { path: 'layers/old/style-system.config.yaml', message: 'Story file not found' },
];

/** Stands in for the built story: the Button grid a real render would show. */
function PreviewFixture() {
  return (
    <div className="grid min-h-0 flex-1 place-items-center overflow-auto rounded border border-po-border bg-white">
      <div className="grid grid-cols-[auto_repeat(3,minmax(0,1fr))] items-center gap-x-8 gap-y-4 p-6 text-sm text-po-dim">
        <span />
        <span>Primary</span>
        <span>Outline</span>
        <span>Ghost</span>
        {(['sm', 'md', 'lg'] as const).map((size) => (
          <div key={size} className="contents">
            <span>{size === 'sm' ? 'Small' : size === 'md' ? 'Medium' : 'Large'}</span>
            <Button size={size} variant="primary">
              Button
            </Button>
            <Button size={size} variant="outline">
              Button
            </Button>
            <Button size={size} variant="ghost">
              Button
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}

function Browser({ state = 'built' }: { state?: MockState }) {
  const [story, setStory] = useState('Playground');
  const [project, setProject] = useState('apps/dashboard');
  const [theme, setTheme] = useState('');
  const [issuesOpen, setIssuesOpen] = useState(state === 'issues');
  const chosen = state === 'built' || state === 'unsaved';

  return (
    <section aria-label="Style system browser" className="flex h-screen w-screen flex-col bg-po-bg text-po-text">
      <header className="flex flex-wrap items-center gap-2 border-b border-po-border px-4 py-2">
        {/* The tab already reads "Style system"; the heading stays for screen readers. */}
        <h1 className="sr-only">Style system</h1>
        {state === 'discovering' ? null : (
          <>
            {chosen ? (
              <>
                <Button size="sm" variant="ghost" className={target}>
                  <ArrowLeftIcon className="size-4" />
                  All components
                </Button>
                <Combobox
                  label="Component"
                  placeholder="Search 24 components"
                  className="min-w-48 flex-1"
                  options={components}
                  selected={[BUTTON]}
                  onSelect={noop}
                />
              </>
            ) : null}
            <div className="flex gap-2">
              <Combobox
                label="Folder"
                placeholder="All folders"
                className="w-40"
                options={folders}
                selected={['']}
                onSelect={noop}
              />
              <Combobox
                label="Tags"
                placeholder="Any tag"
                className="w-32"
                multiple
                options={tags}
                selected={['']}
                onSelect={noop}
              />
            </div>
          </>
        )}
        {state === 'issues' ? (
          <Button
            size="xs"
            variant="ghost"
            className={cn('shrink-0', target)}
            aria-expanded={issuesOpen}
            onClick={() => setIssuesOpen((open) => !open)}
          >
            <Dot tone="yellow" />
            {`${issues.length} discovery issues`}
          </Button>
        ) : null}
        {chosen ? null : (
          <Button
            size="icon-md"
            variant="ghost"
            className={cn('ml-auto', iconTarget)}
            aria-label="Scan for components again"
            title="Scan for components again"
            disabled={state === 'discovering'}
          >
            <RefreshIcon className={cn('size-4', state === 'discovering' && 'motion-safe:animate-spin')} />
          </Button>
        )}
      </header>
      {issuesOpen ? (
        <ul className="mx-4 my-2 grid gap-1 rounded border border-po-border bg-po-panel px-3 py-2 text-sm">
          {issues.map((entry) => (
            <li key={entry.path} className="flex min-w-0 flex-wrap gap-x-2">
              <span className="break-all font-mono text-po-text">{entry.path}</span>
              <span className="text-po-dim">{entry.message}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {state === 'discovering' ? (
        <div role="status" className="grid flex-1 place-items-center">
          <Spinner label="Discovering style systems" />
        </div>
      ) : chosen ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-po-border px-4 py-2">
            <Select value={story} onValueChange={setStory}>
              <SelectTrigger aria-label="Story export" className={cn('w-36 min-w-0', target)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="Playground">Playground</SelectItem>
                <SelectItem value="Disabled">Disabled</SelectItem>
              </SelectContent>
            </Select>
            <Select value={project} onValueChange={setProject}>
              <SelectTrigger aria-label="Rendering project" className={cn('w-44 min-w-0', target)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projects.map((entry) => (
                  <SelectItem key={entry.value} value={entry.value}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Tabs value={theme} onValueChange={setTheme}>
              <TabsList aria-label="Preview theme">
                <TabsTrigger value="" className={target}>
                  Default
                </TabsTrigger>
                {PREVIEW_THEMES.map((entry) => (
                  <TabsTrigger key={entry.name} value={entry.name} title={entry.label} className={target}>
                    {entry.short}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <output
              aria-live="polite"
              className={cn('min-w-24 flex-1 truncate text-sm text-po-dim', state === 'unsaved' && 'text-po-magenta')}
            >
              {state === 'unsaved'
                ? 'Save changes to preview. Preview uses saved source.'
                : 'Preview ready. Refresh after source edits.'}
            </output>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <Button
                size="icon-md"
                variant="ghost"
                className={iconTarget}
                aria-label="Refresh preview"
                title="Refresh preview"
                disabled={state === 'unsaved'}
              >
                <RefreshIcon className="size-4" />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-md"
                    variant="ghost"
                    className={iconTarget}
                    aria-label="More preview actions"
                    title="More preview actions"
                  >
                    <KebabIcon className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem>Export PNG</DropdownMenuItem>
                  <DropdownMenuItem>Copy story path</DropdownMenuItem>
                  <DropdownMenuItem>Scan for components again</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          <div className="flex min-h-0 flex-1 flex-col px-4 py-3">
            <PreviewFixture />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-po-border px-4 py-2">
            <span className="min-w-0 flex-1 truncate text-sm text-po-dim">Mark it up and send feedback in Author.</span>
            <Button size="sm" variant="primary" className={target}>
              Author this story
            </Button>
          </div>
        </>
      ) : (
        // No component yet: browse the catalog instead of a blank page.
        <div aria-label="Components" className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-3">
          <Input aria-label="Filter components" type="search" className={target} placeholder="Filter 24 components" />
          <div className="min-h-0 flex-1 overflow-y-auto pr-1">
            {groups.map(({ group, items }) => (
              <section key={group} aria-label={group} className="pb-4">
                <h2 className="sticky top-0 z-10 flex items-baseline gap-2 border-b border-po-border-soft bg-po-rail px-2 py-1.5 text-base font-semibold text-po-hi">
                  {group}
                  <span className="text-sm font-normal text-po-dim">{items.length}</span>
                </h2>
                <ul className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-2">
                  {items.map((entry) => (
                    <li key={entry.value}>
                      <Button
                        variant="outline"
                        title={entry.value}
                        className="h-auto min-h-11 w-full flex-col items-start gap-0.5 bg-po-panel px-3 py-2 text-left"
                      >
                        <span className="w-full truncate text-base font-medium text-po-text">
                          {entry.label.split('/').at(-1)}
                        </span>
                        <span className="w-full truncate text-sm font-normal text-po-dim">{entry.detail}</span>
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

const meta = {
  title: 'StyleSystem/Design/Browser',
  component: Browser,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = { render: () => <Browser /> };
export const NothingChosen = { render: () => <Browser state="nothing" /> };
export const Discovering = { render: () => <Browser state="discovering" /> };
export const UnsavedSource = { render: () => <Browser state="unsaved" /> };
export const DiscoveryIssues = { render: () => <Browser state="issues" /> };
