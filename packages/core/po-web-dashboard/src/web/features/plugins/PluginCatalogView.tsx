import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  ChevronDownIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  PuzzleIcon,
  SearchIcon,
  SettingsNote,
} from '@agimon-ai/po-web-components';

import type { PluginEntry, PluginScope } from '../../../types/plugins';
import { ScopeSwitch } from '../../components/ScopeSwitch';
import { formatCategoryLabel, groupInstalledEntries } from '../../lib/catalogEntries';
import { PluginMark } from './PluginMark';

export const ALL_CATEGORIES = 'All';
/** The filter for plugins that come from Codex or Claude Code rather than Po. */
export const EXTERNAL_CATEGORY = 'From Codex and Claude';

export interface PluginCatalogViewProps {
  searchInHeader?: boolean;
  /** Opens the presets editor; offered as "Edit presets" in the preset chooser, or as a button without one. */
  onPresets?: () => void;
  /** Installed only: the presets to read On and Off against, and where Turn on adds. */
  presetOptions?: readonly { name: string; isDefault: boolean }[];
  /** The preset Installed shows; the scope's default unless the person picked another. */
  preset?: string;
  onPresetChange?: (preset: string) => void;
  plugins: readonly PluginEntry[];
  categories: readonly string[];
  category: string;
  onCategoryChange: (category: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  scope: PluginScope;
  /** Offered only when a workspace is selected; the host scope is always available. */
  scopes: readonly PluginScope[];
  onScopeChange: (scope: PluginScope) => void;
  /** The preset Turn on adds to, as a full line: "Joins Everyday (host default)". */
  destination: string;
  status: 'loading' | 'ready' | 'error';
  error?: string;
  onRetry?: () => void;
  /** The host can't be reached: browsing what was loaded still works, changes wait. */
  pending?: boolean;
  offline?: boolean;
  /** Set right after a plugin with no setup was turned on, so the person can take it back. */
  justTurnedOn?: PluginEntry;
  onUndo?: () => void;
  /** `installed` groups entries by operational state when unfiltered; `discover` features a curated shelf. */
  mode?: 'installed' | 'discover';
  /** Whether the external source card should appear; defaults to whether any visible entry is external. */
  showExternalCategory?: boolean;
  /** Hide the inline scope switch when the page header already hosts it. */
  hideScopeSwitch?: boolean;
  /** Offered in the Installed empty state so the person can jump straight to Discover. */
  onBrowseDiscover?: () => void;
  /** Set when everything in the catalog is installed: the Discover empty state then points to Installed. */
  onBrowseInstalled?: () => void;
  onOpen: (plugin: PluginEntry, tab?: 'settings') => void;
  onInstall: (plugin: PluginEntry) => void;
  onTurnOn: (plugin: PluginEntry) => void;
}

export const MADE_BY_PO_CATEGORY = 'Made by Po';
export const BUILTIN_CATEGORY = 'Built in';
const hero = new URL('./artwork/po-feature.webp', import.meta.url).href;
const shelfOrder = ['spreadsheet', 'team', 'browser', 'video-editor', 'design', 'source-control'];
export function CatalogSearch({ query, onQueryChange }: Pick<PluginCatalogViewProps, 'query' | 'onQueryChange'>) {
  const t = useT();
  const label = t('webDashboard.plugins.search', 'Search plugins');
  return (
    <Input
      type="search"
      className="order-last w-full sm:order-none sm:ml-auto sm:w-56"
      aria-label={label}
      placeholder={label}
      value={query}
      onChange={(e) => onQueryChange(e.target.value)}
    />
  );
}
export function PluginCatalogView(props: PluginCatalogViewProps) {
  const t = useT();
  const { status, plugins, category, mode = 'discover', onCategoryChange, onOpen, scope, onPresets } = props;
  const labels = new Map([
    ['creative', t('webDashboard.plugins.category.creative', 'Creative')],
    ['productivity', t('webDashboard.plugins.category.productivity', 'Productivity')],
    ['development', t('webDashboard.plugins.category.development', 'Development')],
    ['other', t('webDashboard.plugins.category.other', 'Other')],
    [MADE_BY_PO_CATEGORY, t('webDashboard.plugins.madeByPo', 'Made by Po')],
    [BUILTIN_CATEGORY, t('webDashboard.plugins.category.builtIn', 'Built in')],
    [EXTERNAL_CATEGORY, t('webDashboard.plugins.category.external', 'From Codex and Claude')],
  ]);
  const installed = t('webDashboard.plugins.installed', 'Installed');
  const po = plugins.filter((p) => p.source === 'po' && p.localPluginId === undefined);
  // Installed also lists Po's built-in plugins, as Default: every session has them whatever the preset.
  const groups =
    mode === 'installed'
      ? groupInstalledEntries(
          plugins.filter((p) => p.source === 'po'),
          props.preset === undefined ? {} : { preset: props.preset },
        )
      : [];
  const titles = {
    attention: t('webDashboard.plugins.group.attention', 'Needs attention'),
    installing: t('webDashboard.plugins.group.installing', 'Installing'),
    on:
      props.preset === undefined
        ? t('webDashboard.plugins.group.onIn', 'On in {space}', { space: scope.label })
        : t('webDashboard.plugins.group.onInPreset', 'On in {preset}', { preset: props.preset }),
    off: t('webDashboard.plugins.state.off', 'Off'),
    builtin: t('webDashboard.plugins.group.default', 'Default'),
  };
  const more = [];
  if (props.showExternalCategory ?? plugins.some((p) => p.source !== 'po')) more.push(EXTERNAL_CATEGORY);
  const featured = po.find((p) => p.id === 'image-gen');
  const ranked = shelfOrder.flatMap((id) => po.filter((p) => p.id === id));
  const items = [...ranked, ...po.filter((p) => p !== featured && !ranked.includes(p))].slice(0, 6);
  const searching = props.query.trim() !== '';
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {!props.hideScopeSwitch && <ScopeSwitch {...props} />}
      {!props.searchInHeader && <CatalogSearch {...props} />}
      {category !== ALL_CATEGORIES && plugins.length > 0 && (
        <Button variant="ghost" className="self-start" onClick={() => onCategoryChange(ALL_CATEGORIES)}>
          ‹ {mode === 'installed' ? installed : t('webDashboard.plugins.discover', 'Discover')}
        </Button>
      )}
      {props.offline ? (
        <SettingsNote role="status" className="rounded-md border border-po-border bg-po-panel px-4 py-3">
          {t(
            'webDashboard.plugins.offline',
            "{host} isn't answering right now. You can look around; installs and changes will work again once it's back.",
            { host: props.scope.host },
          )}
        </SettingsNote>
      ) : null}

      {props.justTurnedOn ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-po-edge-green bg-po-tint-green px-4 py-3"
        >
          <span className="text-base text-po-hi">
            {t('webDashboard.plugins.justTurnedOn', '{name} is on. New sessions start with it.', {
              name: props.justTurnedOn.name,
            })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="min-h-11 sm:min-h-8"
            disabled={props.offline || props.pending}
            onClick={props.onUndo}
          >
            {t('webDashboard.plugins.undo', 'Undo')}
          </Button>
        </div>
      ) : null}

      {status === 'error' ? (
        <EmptyState
          tone="error"
          title={t('webDashboard.plugins.loadFailed', "The plugin list didn't load")}
          description={props.error ?? t('webDashboard.plugins.unreachable', 'Po could not reach the host.')}
          {...(props.onRetry === undefined
            ? {}
            : { action: { label: t('webDashboard.common.retry', 'Retry'), onAction: props.onRetry } })}
        />
      ) : status === 'loading' ? (
        <p role="status">{t('webDashboard.plugins.loading', 'Loading plugins')}…</p>
      ) : plugins.length === 0 && searching ? (
        <EmptyState
          icon={<SearchIcon />}
          title={t('webDashboard.plugins.noMatchTitle', 'No plugins match')}
          description={t(
            'webDashboard.plugins.noMatchDescription',
            'Nothing matches "{query}". Try a shorter word or another category.',
            { query: props.query },
          )}
          secondaryAction={{
            label: t('webDashboard.plugins.clearSearch', 'Clear search'),
            onAction: () => props.onQueryChange(''),
          }}
        />
      ) : plugins.length === 0 && props.category !== ALL_CATEGORIES ? (
        <EmptyState
          icon={<PuzzleIcon />}
          title={t('webDashboard.plugins.emptyCategoryTitle', 'Nothing in this category yet')}
          description={t(
            'webDashboard.plugins.emptyCategoryDescription',
            'Plugins in this category show up here once the catalog has them.',
          )}
          secondaryAction={{
            label: t('webDashboard.plugins.showAll', 'Show all plugins'),
            onAction: () => props.onCategoryChange(ALL_CATEGORIES),
          }}
        />
      ) : plugins.length === 0 && mode === 'installed' ? (
        <>
          <h1>{t('webDashboard.plugins.noInstalled', 'No plugins installed')}</h1>
          {props.onBrowseDiscover && (
            <Button variant="primary" onClick={props.onBrowseDiscover}>
              {t('webDashboard.plugins.discoverPlugins', 'Discover plugins')}
            </Button>
          )}
        </>
      ) : plugins.length === 0 && mode === 'discover' && props.onBrowseInstalled !== undefined ? (
        <EmptyState
          icon={<PuzzleIcon />}
          title={t('webDashboard.plugins.discoverEmptyTitle', 'Nothing new to add')}
          description={t(
            'webDashboard.plugins.discoverEmptyDescription',
            'Every plugin in the catalog is already installed. Manage them on the Installed tab.',
          )}
          action={{
            label: t('webDashboard.plugins.seeInstalled', 'See installed'),
            onAction: props.onBrowseInstalled,
          }}
        />
      ) : plugins.length === 0 ? (
        <EmptyState
          icon={<PuzzleIcon />}
          title={t('webDashboard.plugins.emptyTitle', 'No plugins yet')}
          description={t(
            'webDashboard.plugins.emptyDescription',
            'The catalog on this computer is empty. Plugins show up here once it lists them.',
          )}
        />
      ) : searching || category !== ALL_CATEGORIES ? (
        <Shelf
          title={
            searching
              ? t('webDashboard.plugins.results', 'Search results')
              : (labels.get(category) ?? formatCategoryLabel(category))
          }
          items={plugins}
          onOpen={onOpen}
        />
      ) : mode === 'installed' ? (
        <>
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-3xl font-semibold">{installed}</h1>
            {props.presetOptions && props.presetOptions.length > 0 && props.onPresetChange ? (
              <PresetChooser
                options={props.presetOptions}
                preset={props.preset}
                onPresetChange={props.onPresetChange}
                onPresets={onPresets}
                disabled={props.pending}
              />
            ) : (
              onPresets && (
                <Button variant="outline" onClick={onPresets}>
                  {t('webDashboard.plugins.presets', 'Presets')}
                </Button>
              )
            )}
          </div>
          {groups.map((group) => (
            <Shelf
              key={group.key}
              title={titles[group.key] + ' · ' + group.entries.length}
              items={group.entries}
              onOpen={onOpen}
            />
          ))}
          {more.length > 0 && (
            <>
              <h2 className="text-xl font-semibold">{t('webDashboard.plugins.more', 'More')}</h2>
              <div className="grid gap-3 sm:grid-cols-2">
                {more.map((key) => (
                  <Button
                    variant="outline"
                    key={key}
                    className="h-auto min-h-14 justify-between whitespace-normal wrap-anywhere"
                    onClick={() => onCategoryChange(key)}
                  >
                    {labels.get(key)} <span aria-hidden>›</span>
                  </Button>
                ))}
              </div>
            </>
          )}
        </>
      ) : (
        <>
          {featured && (
            <section className="grid overflow-hidden rounded-xl bg-po-deep sm:grid-cols-3">
              <div className="flex flex-col items-start justify-center gap-3 p-6">
                <p className="text-sm font-semibold text-po-green">
                  {t('webDashboard.plugins.featured', 'Featured plugin')}
                </p>
                <h1 className="text-3xl font-semibold wrap-anywhere">{featured.name}</h1>
                <p className="text-po-text">
                  {t('webDashboard.plugins.imageMakerIntro', 'Create and edit images with Po.')}
                </p>
                <Button variant="primary" onClick={() => onOpen(featured)}>
                  {t('webDashboard.plugins.viewPlugin', 'View plugin')}
                </Button>
              </div>
              <img className="h-full w-full object-cover sm:col-span-2" alt="" src={hero} />
            </section>
          )}
          {items.length > 0 && (
            <Shelf
              title={labels.get(MADE_BY_PO_CATEGORY) ?? MADE_BY_PO_CATEGORY}
              items={items}
              onOpen={onOpen}
              onAll={() => onCategoryChange(MADE_BY_PO_CATEGORY)}
            />
          )}
          <h2 className="text-xl font-semibold">{t('webDashboard.plugins.browseByCategory', 'Browse by category')}</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {['creative', 'productivity', 'development', 'other'].map((key) => (
              <Button
                variant="outline"
                key={key}
                className="h-auto min-h-11 justify-between whitespace-normal wrap-anywhere"
                onClick={() => onCategoryChange(key)}
              >
                {labels.get(key)} <span aria-hidden>›</span>
              </Button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
function Shelf({
  title,
  items,
  onOpen,
  onAll,
}: {
  title: string;
  items: readonly PluginEntry[];
  onOpen: PluginCatalogViewProps['onOpen'];
  onAll?: () => void;
}) {
  const t = useT();
  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-xl font-semibold wrap-anywhere">{title}</h2>
        {onAll && (
          <Button variant="ghost" onClick={onAll} className="text-po-green">
            {t('webDashboard.plugins.seeAll', 'See all')} ›
          </Button>
        )}
      </div>
      <div className="grid gap-x-6 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((plugin) => {
          const attention = plugin.attention ?? 0;
          return (
            <div key={plugin.id} className="flex min-w-0 items-center border-b border-po-border-soft">
              <Button
                variant="ghost"
                aria-label={plugin.name}
                onClick={() => onOpen(plugin)}
                className="flex h-auto rounded-none px-0 text-base font-normal whitespace-normal items-center gap-3 min-w-0 flex-1 py-3 text-left"
              >
                <PluginMark icon={plugin.icon} logo={plugin.logo} mark={plugin.mark} />
                <span className="min-w-0 flex-1 wrap-anywhere">
                  <strong className="block font-semibold">{plugin.name}</strong>
                  <span className="text-sm text-po-dim">{plugin.description}</span>
                </span>
                <span aria-hidden className="text-po-dim">
                  ›
                </span>
              </Button>
              {attention > 0 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-11 text-po-yellow"
                  aria-label={
                    attention === 1
                      ? t('webDashboard.plugins.attention.one', '1 item needs attention in {name}', {
                          name: plugin.name,
                        })
                      : t('webDashboard.plugins.attention.many', '{count} items need attention in {name}', {
                          count: attention,
                          name: plugin.name,
                        })
                  }
                  onClick={() => onOpen(plugin, 'settings')}
                >
                  <AlertIcon aria-hidden className="size-4" />
                  {t('webDashboard.plugins.attention.count', '{count} to check', { count: attention })}
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Which preset Installed reads On and Off against, and where Turn on adds. Lists every preset in
 * the scope, marks the default, and opens the presets editor last.
 */
function PresetChooser({
  options,
  preset,
  onPresetChange,
  onPresets,
  disabled,
}: {
  options: readonly { name: string; isDefault: boolean }[];
  preset: string | undefined;
  onPresetChange: (preset: string) => void;
  onPresets?: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  const selected = options.find((option) => option.name === preset) ?? options.find((option) => option.isDefault);
  const label = t('webDashboard.plugins.presetChooser.label', 'Preset');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          data-testid="plugins-preset"
          aria-label={t('webDashboard.plugins.presetChooser.aria', 'Show plugins for preset {preset}', {
            preset: selected?.name ?? '',
          })}
          className="min-w-0 max-w-64 gap-1.5"
        >
          <span className="font-medium text-po-hi">{label}</span>
          {selected ? <span className="min-w-0 truncate text-po-dim">{selected.name}</span> : null}
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuLabel>{t('webDashboard.plugins.presets', 'Presets')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={selected?.name ?? ''} onValueChange={onPresetChange}>
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.name}
              value={option.name}
              disabled={disabled}
              data-testid={`plugins-preset-${option.name}`}
            >
              <span className="min-w-0 truncate">{option.name}</span>
              {option.isDefault ? (
                <span className="ml-2 text-po-dim">{t('webDashboard.plugins.presetChooser.default', 'default')}</span>
              ) : null}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {onPresets ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onPresets} data-testid="plugins-preset-edit">
              {t('webDashboard.plugins.presetChooser.edit', 'Edit presets')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
