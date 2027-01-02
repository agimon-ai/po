import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Design target: the Artifacts face grouped by plugin source, rendered
 * through the real ArtifactSourcesView. The host owns the frame: search across
 * every file, Mark all viewed, the load state, the source menu, and the
 * Files catch-all (Recent opens first). Each plugin fills `artifacts.source` and
 * draws its section from Group, Tile and Row; the bodies below are fixtures of
 * what each plugin draws. Linked lists the files of the sessions this one started,
 * one folder per session, and shows only when there are any. Every handler is local state.
 */
import {
  Button,
  DEFAULT_FILE_BROWSER_FILTERS,
  DownloadIcon,
  ExternalLinkIcon,
  FileBrowser,
  type FileBrowserLayout,
  type FileItem,
  type FileSort,
  type FileSortDirection,
  FolderIcon,
  GlobeIcon,
  ImageIcon,
  KebabIcon,
  ListIcon,
  LoaderIcon,
  PaletteIcon,
  ShrinkIcon,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { linkedFiles } from '../_lib/artifactView';
import { agoLabel, type ArtifactSourceHost, FOCUS_RING } from './ArtifactSourceParts';
import { type ArtifactSourceSection, ArtifactSourcesView } from './ArtifactSourcesView';

const NOW = Date.UTC(2026, 9, 22, 9, 0);
const MINUTE = 60000;
const BASELINE = NOW - 40 * MINUTE;
const file = (path: string, size: number, minutesAgo: number): FileItem => ({
  path,
  name: path.split('/').at(-1)!,
  size,
  modifiedAt: NOW - minutesAgo * MINUTE,
});
const ITEMS: FileItem[] = [
  file('screenshots/20261022T085600-checkout.example.com.png', 140000, 4),
  file('screenshots/20261022T085400-checkout.example.com.png', 138000, 6),
  file('screenshots/20261022T081000-docs.stripe.com.png', 120000, 50),
  file('downloads/invoice-1042/invoice.pdf', 82000, 90),
  file('generated-images/a-red-fox-in-snow-ab12cd34ef56.png', 182000, 2),
  file('generated-images/a-red-fox-in-snow-9f8e7d6c5b4a.png', 176000, 3),
  file('generated-images/po-logo-jade-leaf-0a1b2c3d4e5f.png', 64000, 55),
  file('style-system-renders/artifacts-sourcesface-closed-1a2b3c4d.png', 88000, 8),
  file('style-system-renders/artifacts-sourcesface-closed-dark-5e6f7a8b.png', 90000, 8),
  file('style-system-renders/components-button-primary-2c3d4e5f.png', 40000, 65),
  file('compaction/epoch-2/summary.md', 5100, 20),
  file('compaction/epoch-10/summary.md', 6200, 15),
  file('compaction/epoch-10/checkpoint-1.md', 2400, 25),
  file('compaction/in-epoch/checkpoint-2.md', 3100, 12),
  file('plans/artifacts-grouped-by-plugin-1792656000000.md', 14000, 10),
  file('plans/session-changes-inbox-1792640000000.md', 9000, 120),
  file('notes.md', 1200, 30),
  file('workflows/dev-feature-artifact-sources/plan.md', 4200, 18),
  file('workflows/dev-feature-artifact-sources/implementation.md', 2600, 1),
  file('workflows/dev-fix-login-redirect/plan.md', 3000, 160),
  file('workflows/dev-fix-login-redirect/implementation.md', 5200, 140),
  file('workflows/dev-fix-login-redirect/verification.md', 1900, 128),
  file('workflows/dev-fix-login-redirect/review.md', 2100, 122),
];
/**
 * What po-workflow reads from its own run store: the run's title and state,
 * and every job's declared artifact, so files still to come are visible too.
 */
type JobState = 'done' | 'running' | 'waiting' | 'failed' | 'pending';
interface WorkflowRun {
  folder: string;
  workflow: string;
  title: string;
  jobs: readonly { job: string; artifact: string; state: JobState }[];
}
const RUNS: readonly WorkflowRun[] = [
  {
    folder: 'dev-feature-artifact-sources',
    workflow: 'dev-feature',
    title: 'Artifacts grouped by plugin',
    jobs: [
      { job: 'Plan', artifact: 'plan.md', state: 'done' },
      { job: 'Implement', artifact: 'implementation.md', state: 'running' },
      { job: 'Verify', artifact: 'verification.md', state: 'pending' },
      { job: 'Review', artifact: 'review.md', state: 'pending' },
      { job: 'Finalize', artifact: 'summary.md', state: 'pending' },
    ],
  },
  {
    folder: 'dev-fix-login-redirect',
    workflow: 'dev-fix',
    title: 'Login redirect loop',
    jobs: [
      { job: 'Plan', artifact: 'plan.md', state: 'done' },
      { job: 'Implement', artifact: 'implementation.md', state: 'done' },
      { job: 'Verify', artifact: 'verification.md', state: 'done' },
      { job: 'Review', artifact: 'review.md', state: 'waiting' },
      { job: 'Finalize', artifact: 'summary.md', state: 'pending' },
    ],
  },
];
/** What the linked scope answers: paths lead with the child session's id, shown under that session's name. */
const LINKED = linkedFiles({
  items: [
    file('s_blog/drafts/launch-post.md', 8200, 5),
    file('s_blog/drafts/outline.md', 2100, 26),
    file('s_blog/generated-images/hero-jade-leaf.png', 150000, 9),
    file('s_research/notes/competitors.md', 4300, 70),
    file('s_research/sources.csv', 1800, 75),
  ],
  linked: [
    { id: 's_blog', name: 'Blog Post (marketing)' },
    { id: 's_research', name: 'Market research', removedAt: '2026-10-21T20:00:00.000Z' },
  ],
}).items;
/**
 * What each plugin reads from its own metadata (prompt, render manifest), not
 * from file names. The real bodies get this from their plugin, not the host.
 */
const TITLES: Record<string, string> = {
  'generated-images/a-red-fox-in-snow-ab12cd34ef56.png': 'A red fox in snow, morning light',
  'generated-images/a-red-fox-in-snow-9f8e7d6c5b4a.png': 'A red fox in snow, morning light',
  'generated-images/po-logo-jade-leaf-0a1b2c3d4e5f.png': 'Po logo as a jade leaf',
  'style-system-renders/artifacts-sourcesface-closed-1a2b3c4d.png': 'Artifacts/SourcesFace: Closed',
  'style-system-renders/artifacts-sourcesface-closed-dark-5e6f7a8b.png': 'Artifacts/SourcesFace: Closed',
  'style-system-renders/components-button-primary-2c3d4e5f.png': 'Components/Button: Primary',
};
const TINTS = ['bg-po-tint-green', 'bg-po-tint-violet', 'bg-po-tint-yellow', 'bg-po-tint-blue'];
const isNew = (item: FileItem) => item.modifiedAt > BASELINE;
const clock = (item: FileItem) =>
  new Date(item.modifiedAt).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
const epochNumber = (epoch: string) =>
  epoch === 'in-epoch' ? Number.POSITIVE_INFINITY : Number(epoch.replace(/\D/gu, ''));
/** Insertion-ordered groups; the package lib predates Map.groupBy. */
const groupBy = (items: readonly FileItem[], key: (item: FileItem) => string) => {
  const groups = new Map<string, FileItem[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
};

/** po-image-gen: one group per prompt, its variations side by side. */
function ImagesBody({ items, Group, Tile, now }: ArtifactSourcePanelProps) {
  const prompts = groupBy(items, (item) => TITLES[item.path] ?? item.name);
  return (
    <div className="flex flex-col gap-5">
      {[...prompts].map(([prompt, images]) => (
        <Group key={prompt} title={prompt} meta={`${images.length} ${images.length === 1 ? 'image' : 'images'}`}>
          <div className="grid grid-cols-2 gap-2">
            {images.map((item) => (
              <Tile key={item.path} item={item} label={prompt} caption={agoLabel(item.modifiedAt, now)} />
            ))}
          </div>
        </Group>
      ))}
    </div>
  );
}

/** po-style-system: one group per story, light and dark side by side. */
function RendersBody({ items, Group, Tile, now }: ArtifactSourcePanelProps) {
  const stories = groupBy(items, (item) => TITLES[item.path] ?? item.name);
  return (
    <div className="flex flex-col gap-5">
      {[...stories].map(([story, renders]) => (
        <Group key={story} title={story} meta={agoLabel(renders[0]!.modifiedAt, now)}>
          <div className="grid grid-cols-2 gap-2">
            {renders.map((item) => (
              <Tile
                key={item.path}
                item={item}
                label={story}
                caption={item.name.includes('-dark-') ? 'Dark theme' : 'Light theme'}
              />
            ))}
          </div>
        </Group>
      ))}
    </div>
  );
}

/** po-browse: screenshots by site, newest first, then downloads. */
function BrowserBody({ items, Group, Tile, Row }: ArtifactSourcePanelProps) {
  const shots = items.filter((item) => item.path.startsWith('screenshots/'));
  const downloads = items.filter((item) => item.path.startsWith('downloads/'));
  const sites = groupBy(shots, (item) => item.name.replace(/^\d{8}T\d{6}-/u, '').replace(/\.png$/u, ''));
  return (
    <div className="flex flex-col gap-5">
      {[...sites].map(([site, pages]) => (
        <Group key={site} title={site} meta={`${pages.length} ${pages.length === 1 ? 'screenshot' : 'screenshots'}`}>
          <div className="grid grid-cols-2 gap-2">
            {pages.map((item) => (
              <Tile key={item.path} item={item} label={site} caption={clock(item)} />
            ))}
          </div>
        </Group>
      ))}
      {downloads.length > 0 ? (
        <Group title="Downloads">
          <div className="flex flex-col">
            {downloads.map((item) => (
              <Row key={item.path} icon={DownloadIcon} item={item} label={item.name} />
            ))}
          </div>
        </Group>
      ) : null}
    </div>
  );
}

const RUN_STATE: Record<'running' | 'waiting' | 'failed' | 'done', { label: string; className: string }> = {
  running: { label: 'Running', className: 'text-po-green' },
  waiting: { label: 'Waiting for you', className: 'text-po-magenta' },
  failed: { label: 'Failed', className: 'text-po-red' },
  done: { label: 'Done', className: 'text-po-dim' },
};
const runState = (run: WorkflowRun) =>
  (['failed', 'waiting', 'running'] as const).find((state) => run.jobs.some((job) => job.state === state)) ?? 'done';

/** po-workflow: one group per run, active first, every job in order with what it wrote. */
function WorkflowsBody({ items, Row }: ArtifactSourcePanelProps) {
  const order = ['running', 'waiting', 'failed', 'done'];
  const runs = [...RUNS].sort((a, b) => order.indexOf(runState(a)) - order.indexOf(runState(b)));
  return (
    <div className="flex flex-col gap-5">
      {runs.map((run) => {
        const state = RUN_STATE[runState(run)];
        return (
          <section key={run.folder} className="flex flex-col gap-1">
            <h3 className="flex items-baseline gap-2 text-base font-semibold text-po-hi">
              <span className="min-w-0 flex-1 truncate">{run.title}</span>
              <span className={`text-sm font-semibold ${state.className}`}>{state.label}</span>
            </h3>
            <span className="text-sm text-po-dim">{run.workflow}</span>
            <div className="flex flex-col">
              {run.jobs.map((job) => {
                const item = items.find((entry) => entry.path === `workflows/${run.folder}/${job.artifact}`);
                if (!item || job.state === 'pending')
                  return (
                    <div key={job.job} className="flex h-11 items-center gap-3 pr-9">
                      <span aria-hidden className="flex size-4 items-center justify-center">
                        <span className="size-1.5 rounded-full bg-po-border" />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-base text-po-dim">{job.job}</span>
                      <span className="text-sm text-po-dim">Not started</span>
                    </div>
                  );
                return (
                  <Row
                    key={job.job}
                    item={item}
                    label={job.job}
                    icon={job.state === 'running' ? RunningIcon : undefined}
                    badge={
                      job.state === 'running' ? (
                        <span className="text-sm text-po-green">Writing</span>
                      ) : job.state === 'waiting' ? (
                        <span className="rounded-md border border-po-edge-magenta bg-po-tint-magenta px-1.5 text-sm font-semibold text-po-magenta">
                          Review
                        </span>
                      ) : undefined
                    }
                  />
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function RunningIcon({ className }: { className?: string }) {
  return (
    <LoaderIcon aria-hidden className={`${className ?? ''} animate-spin !text-po-green motion-reduce:animate-none`} />
  );
}

/** po-autocompact: the current conversation first, each summary above its checkpoints. */
function CompactionBody({ items, Group, Row }: ArtifactSourcePanelProps) {
  const epochs = [...groupBy(items, (item) => item.path.split('/')[1]!)].sort(
    ([a], [b]) => epochNumber(b) - epochNumber(a),
  );
  return (
    <div className="flex flex-col gap-5">
      {epochs.map(([epoch, files]) => (
        <Group key={epoch} title={epoch === 'in-epoch' ? 'Current conversation' : `Compaction ${epochNumber(epoch)}`}>
          <div className="flex flex-col">
            {[...files]
              .sort((a, b) =>
                a.name === 'summary.md' ? -1 : b.name === 'summary.md' ? 1 : b.modifiedAt - a.modifiedAt,
              )
              .map((item) => (
                <Row
                  key={item.path}
                  item={item}
                  strong={item.name === 'summary.md'}
                  label={item.name === 'summary.md' ? 'Summary' : `Checkpoint ${item.name.replace(/\D/gu, '')}`}
                />
              ))}
          </div>
        </Group>
      ))}
    </div>
  );
}

/** po-plan: one row per plan write_plan saved, newest first, titled from its heading's file name. */
function PlansBody({ items, Row }: ArtifactSourcePanelProps) {
  const title = (name: string) => {
    const words = name.replace(/(?:-\d+)?\.md$/u, '').replaceAll('-', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
  return (
    <div className="flex flex-col">
      {[...items]
        .sort((a, b) => b.modifiedAt - a.modifiedAt)
        .map((item) => (
          <Row key={item.path} item={item} label={title(item.name)} />
        ))}
    </div>
  );
}
/** What each plugin puts in its `artifacts.source` fill. */
const SOURCES = [
  { key: 'workflow:workflows', label: 'Workflows', icon: WorkflowIcon, folders: ['workflows'], panel: WorkflowsBody },
  { key: 'plan:plans', label: 'Plans', icon: ListIcon, folders: ['plans'], panel: PlansBody },
  {
    key: 'browse:browser',
    label: 'Browser',
    icon: GlobeIcon,
    folders: ['screenshots', 'downloads'],
    panel: BrowserBody,
  },
  { key: 'image-gen:images', label: 'Images', icon: ImageIcon, folders: ['generated-images'], panel: ImagesBody },
  {
    key: 'style-system:renders',
    label: 'Renders',
    icon: PaletteIcon,
    folders: ['style-system-renders'],
    panel: RendersBody,
  },
  {
    key: 'autocompact:compaction',
    label: 'Compaction',
    icon: ShrinkIcon,
    folders: ['compaction'],
    panel: CompactionBody,
  },
];
/** Mirrors the line ArtifactsFace renders when the scan stopped early. */
const INCOMPLETE = 'Too many files to show them all. Search only covers the files listed here.';
const claimed = (item: FileItem) =>
  SOURCES.some((source) => source.folders.some((folder) => item.path.startsWith(`${folder}/`)));

function sectionsFor(query: string, linked: boolean, all: readonly FileItem[] = ITEMS): ArtifactSourceSection[] {
  const matching = (items: readonly FileItem[]) =>
    items.filter((item) => `${item.path} ${TITLES[item.path] ?? ''}`.toLowerCase().includes(query.toLowerCase()));
  return [
    ...SOURCES.map(({ folders, ...source }) => ({
      ...source,
      items: matching(all.filter((item) => folders.some((folder) => item.path.startsWith(`${folder}/`)))),
    })),
    { key: 'other', label: 'Files', icon: FolderIcon, items: matching(all.filter((item) => !claimed(item))) },
    ...(linked
      ? [{ key: 'linked', label: 'Linked', icon: ExternalLinkIcon, items: matching(LINKED), tracked: false as const }]
      : []),
  ];
}

/** Host helper fixture: the per-file menu. */
function Actions({ item }: { item: FileItem }) {
  return (
    <button
      type="button"
      aria-label={`Actions for ${item.name}`}
      className={`flex size-8 shrink-0 items-center justify-center rounded-md text-po-dim hover:bg-po-rail ${FOCUS_RING}`}
    >
      <KebabIcon aria-hidden className="size-4" />
    </button>
  );
}

const HOST: ArtifactSourceHost = {
  now: NOW,
  isFresh: isNew,
  open: () => undefined,
  renderThumbnail: (item) =>
    item.name.endsWith('.png') ? (
      <span className={`block h-full w-full ${TINTS[item.name.length % TINTS.length]}`} />
    ) : undefined,
  renderActions: (item) => <Actions item={item} />,
};

/** Files and Linked: the host's generic browser. */
function CatchAll({ section }: { section: ArtifactSourceSection }) {
  const [layout, setLayout] = useState<FileBrowserLayout>('tree');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(DEFAULT_FILE_BROWSER_FILTERS);
  const [sort, setSort] = useState<FileSort>('modified');
  const [direction, setDirection] = useState<FileSortDirection>('desc');
  // Linked opens with its session folders unfolded, so the story shows what is inside them.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        section.key === 'linked'
          ? section.items.flatMap((item) => {
              const parts = item.path.split('/').slice(0, -1);
              return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
            })
          : [],
      ),
  );
  return (
    <FileBrowser
      label={section.label}
      emptyDescription={
        section.key === 'linked'
          ? 'Files from sessions this one started show up here.'
          : 'Other files from this session appear here.'
      }
      items={section.items}
      now={NOW}
      statusOf={section.tracked === false ? undefined : (item) => (isNew(item) ? 'new' : 'viewed')}
      layout={layout}
      onLayoutChange={setLayout}
      query={query}
      onQueryChange={setQuery}
      filters={filters}
      onFiltersChange={setFilters}
      sort={sort}
      direction={direction}
      onSortChange={(nextSort, nextDirection) => {
        setSort(nextSort);
        setDirection(nextDirection);
      }}
      expanded={expanded}
      onToggleFolder={(path) =>
        setExpanded((current) => {
          const next = new Set(current);
          if (next.has(path)) next.delete(path);
          else next.add(path);
          return next;
        })
      }
      onOpen={() => undefined}
    />
  );
}

/** Recent fixtures: one under the limit and one over it, each with a name too long for its tile. */
const RECENT = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    file(
      index === 0
        ? 'notes/quarterly-planning-review-with-the-whole-product-team-final-draft.md'
        : `notes/note-${index + 1}.md`,
      1200,
      index + 1,
    ),
  );

function Face({
  initial,
  dark = false,
  failed,
  menu = false,
  linked = false,
  linkedFailed = false,
  incomplete = false,
  loading = false,
  allViewed = false,
  items,
}: {
  initial?: string;
  dark?: boolean;
  failed?: 'offline' | 'failed';
  menu?: boolean;
  linked?: boolean;
  linkedFailed?: boolean;
  incomplete?: boolean;
  loading?: boolean;
  allViewed?: boolean;
  items?: readonly FileItem[];
}) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const [openKey, setOpenKey] = useState<string | null>(initial ?? null);
  const [query, setQuery] = useState('');
  return (
    <div className="h-[740px] w-[380px] border-l border-po-border-soft">
      <ArtifactSourcesView
        sessionId="story"
        sections={sectionsFor(query, linked, items)}
        openKey={openKey}
        onOpenKeyChange={setOpenKey}
        query={query}
        onQueryChange={setQuery}
        onMarkAllViewed={allViewed ? undefined : () => undefined}
        loading={loading}
        error={
          failed === 'offline'
            ? "This session's computer is offline"
            : failed === 'failed'
              ? "Couldn't load files. Your files are safe."
              : undefined
        }
        onRetry={() => undefined}
        notice={
          incomplete ? (
            <output className="flex shrink-0 items-center gap-2 px-5 pt-2 text-sm text-po-dim">{INCOMPLETE}</output>
          ) : linkedFailed ? (
            // Mirrors the linked-failure line ArtifactsFace renders above the list.
            <output className="flex shrink-0 items-center gap-2 px-5 pt-2 text-sm text-po-dim">
              <span className="min-w-0 flex-1">Files from linked sessions didn't load</span>
              <Button variant="ghost" size="sm">
                Try again
              </Button>
            </output>
          ) : undefined
        }
        defaultMenuOpen={menu}
        host={allViewed ? { ...HOST, isFresh: () => false } : HOST}
        renderCatchAll={(section) => <CatchAll key={section.key} section={section} />}
      />
    </div>
  );
}

const meta = { title: 'Artifacts/SourcesFace', tags: ['style-system', 'mockup', 'web'] };
export default meta;

export const RecentOpen = { render: () => <Face /> };
export const BrowserOpen = { render: () => <Face initial="browse:browser" /> };
export const ImagesOpen = { render: () => <Face initial="image-gen:images" /> };
export const RendersOpen = { render: () => <Face initial="style-system:renders" /> };
export const CompactionOpen = { render: () => <Face initial="autocompact:compaction" /> };
export const FilesOpen = { render: () => <Face initial="other" /> };
export const DarkBrowserOpen = { render: () => <Face initial="browse:browser" dark /> };
export const WorkflowsOpen = { render: () => <Face initial="workflow:workflows" /> };
export const PlansOpen = { render: () => <Face initial="plan:plans" /> };
export const LoadFailedState = { render: () => <Face failed="failed" /> };
export const LoadFailedOffline = { render: () => <Face failed="offline" /> };
export const Loading = { render: () => <Face loading /> };
export const ZeroUnseen = { render: () => <Face allViewed /> };
export const RecentSixItems = { render: () => <Face items={RECENT(6)} /> };
export const RecentSevenItems = { render: () => <Face items={RECENT(7)} /> };
export const LinkedFailed = { render: () => <Face initial="other" linkedFailed /> };
export const Incomplete = { render: () => <Face incomplete /> };
export const IncompleteFiles = { render: () => <Face initial="other" incomplete /> };
export const DarkIncomplete = { render: () => <Face incomplete dark /> };
export const SourceMenuOpen = { render: () => <Face initial="browse:browser" menu /> };
export const LinkedOpen = { render: () => <Face initial="linked" linked /> };
export const DarkLinkedOpen = { render: () => <Face initial="linked" linked dark /> };
export const LinkedSourceMenuOpen = { render: () => <Face initial="linked" linked menu /> };
