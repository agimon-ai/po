import { useState } from 'react';

import type { PluginScope } from '../../../types/plugins';
import { ScopeSwitch } from '../../components/ScopeSwitch';
import { StoryFrame } from '../../components/Story.fixture.tsx';
import { categoriesFor, filterEntries, isInstalledTabEntry } from '../../lib/catalogEntries';
import {
  ALL_CATEGORIES,
  CatalogSearch,
  MADE_BY_PO_CATEGORY,
  EXTERNAL_CATEGORY,
  PluginCatalogView,
} from './PluginCatalogView';
import {
  HOST_DESTINATION,
  HOST_SCOPE,
  PLUGINS,
  SCHEDULE,
  SCOPES,
  WORKSPACE_DESTINATION,
  WORKSPACE_SCOPE,
  themeStyle,
} from './plugins.fixture';
import { PluginsPageView, type PluginsTab } from './PluginsPageView';

/**
 * Target for the Plugins page the rail opens. Studio Mac with the sample-site workspace selected;
 * Image maker is on but waiting for its ChatGPT sign-in, Browser is installing, and Git failed to
 * install. Fixed data, no requests.
 */
const meta = { title: 'Web/Plugins/Catalog', tags: ['style-system'] };
export default meta;

type Variant = {
  dark?: boolean;
  narrow?: boolean;
  tab?: PluginsTab;
  scope?: PluginScope;
  query?: string;
  category?: string;
  status?: 'loading' | 'ready' | 'error';
  offline?: boolean;
  undo?: boolean;
  emptyInstalled?: boolean;
};

function Target({
  dark,
  narrow,
  tab: initialTab = 'installed',
  scope: initialScope = HOST_SCOPE,
  ...variant
}: Variant) {
  const [tab, setTab] = useState<PluginsTab>(initialTab);
  const [query, setQuery] = useState(variant.query ?? '');
  const [category, setCategory] = useState(variant.category ?? ALL_CATEGORIES);
  const [scope, setScope] = useState(initialScope);
  const annotated = PLUGINS.map((plugin) => (plugin.setup === 'needs-setup' ? { ...plugin, attention: 1 } : plugin));
  const installedAll = variant.emptyInstalled ? [] : annotated.filter(isInstalledTabEntry);
  const categoriesByName: Record<string, string> = {
    Create: 'creative',
    Organise: 'productivity',
    Coding: 'development',
  };
  const discoverAll = annotated.map((plugin) => ({
    ...plugin,
    category: categoriesByName[plugin.category] ?? 'other',
  }));
  const activePool = tab === 'installed' ? installedAll : discoverAll;
  const categories = categoriesFor(activePool);
  const hasExternal = activePool.some((plugin) => plugin.source !== 'po');
  const shown = filterEntries(
    category === MADE_BY_PO_CATEGORY ? activePool.filter((plugin) => plugin.source === 'po') : activePool,
    query,
    category === MADE_BY_PO_CATEGORY ? ALL_CATEGORIES : category,
    ALL_CATEGORIES,
    EXTERNAL_CATEGORY,
  );
  const attentionCount = installedAll.reduce((sum, entry) => sum + (entry.attention ?? 0), 0);
  const destination = scope.kind === 'host' ? HOST_DESTINATION : WORKSPACE_DESTINATION;
  const catalogProps = {
    plugins: shown,
    categories,
    category,
    onCategoryChange: setCategory,
    query,
    onQueryChange: setQuery,
    scope,
    scopes: SCOPES,
    onScopeChange: setScope,
    destination,
    status: variant.status ?? 'ready',
    error: variant.status === 'error' ? 'Studio Mac took too long to answer.' : undefined,
    offline: variant.offline,
    justTurnedOn: variant.undo ? { ...SCHEDULE, install: 'installed' as const, inPresets: ['Everyday'] } : undefined,
    onUndo: () => undefined,
    onRetry: () => undefined,
    onOpen: () => undefined,
    onInstall: () => undefined,
    onTurnOn: () => undefined,
    showExternalCategory: hasExternal,
    hideScopeSwitch: true,
    searchInHeader: true,
  };
  return (
    <div style={themeStyle(dark ? 'dark' : 'light')} className="min-h-screen w-screen bg-po-bg font-sans text-po-text">
      <StoryFrame
        className={
          narrow
            ? 'mx-auto min-h-screen w-screen max-w-sm bg-po-bg p-4'
            : 'mx-auto min-h-screen w-screen max-w-6xl bg-po-bg p-6'
        }
      >
        <PluginsPageView
          search={<CatalogSearch query={query} onQueryChange={setQuery} />}
          tab={tab}
          onTabChange={(next) => {
            setTab(next);
            setCategory(ALL_CATEGORIES);
          }}
          installedCount={installedAll.length}
          installedAttention={attentionCount}
          scopeSwitch={<ScopeSwitch scope={scope} scopes={SCOPES} onScopeChange={setScope} />}
          installed={
            <PluginCatalogView
              {...catalogProps}
              mode="installed"
              onPresets={() => setTab('presets')}
              onBrowseDiscover={() => setTab('discover')}
            />
          }
          discover={<PluginCatalogView {...catalogProps} mode="discover" />}
          presets={<p>Presets</p>}
          library={null}
        />
      </StoryFrame>
    </div>
  );
}

export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target dark /> };
export const Narrow = { render: () => <Target narrow /> };
export const Discover = { render: () => <Target tab="discover" /> };
export const DiscoverNarrow = { render: () => <Target tab="discover" narrow /> };
export const InstalledEmpty = { render: () => <Target tab="installed" emptyInstalled /> };
export const WorkspaceScope = { render: () => <Target scope={WORKSPACE_SCOPE} /> };
export const FromCodexAndClaude = { render: () => <Target tab="discover" category={EXTERNAL_CATEGORY} /> };
export const NoMatch = { render: () => <Target tab="discover" query="spreadsheet" /> };
export const TurnedOnWithUndo = { render: () => <Target tab="discover" undo /> };
export const Offline = { render: () => <Target offline /> };
export const Loading = { render: () => <Target status="loading" /> };
export const LoadFailed = { render: () => <Target status="error" /> };

export const Viewing = { render: () => <Target query="image" scope={WORKSPACE_SCOPE} /> };

export const ViewingDark = {
  render: () => <Target query="image" scope={WORKSPACE_SCOPE} dark />,
};

export const ViewingPhone = {
  render: () => <Target query="image" scope={WORKSPACE_SCOPE} narrow />,
};

export const ViewingPhoneDark = {
  render: () => <Target query="image" scope={WORKSPACE_SCOPE} narrow dark />,
};
