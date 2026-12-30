import { type ReactNode, useState } from 'react';

import type { PluginEntry } from '../../../types/plugins';
import { filterEntries } from '../../lib/catalogEntries';
import {
  ALL_CATEGORIES,
  BUILTIN_CATEGORY,
  EXTERNAL_CATEGORY,
  MADE_BY_PO_CATEGORY,
  CatalogSearch,
  PluginCatalogView,
} from './PluginCatalogView';
import { themeStyle, WORKSPACE_SCOPE, SCOPES } from './plugins.fixture';
import { PluginsPageView, type PluginsTab } from './PluginsPageView';
const cards = [
  {
    id: 'image-gen',
    category: 'creative',
    name: 'Image maker',
    description: 'Create and edit images',
    logo: new URL('../../../../../../../layers/web/po-image-gen/store/icon.png', import.meta.url).href,
  },
  {
    id: 'spreadsheet',
    category: 'productivity',
    name: 'Spreadsheets',
    description: 'Edit Excel workbooks',
    logo: new URL('../../../../../../../layers/web/po-spreadsheet/store/icon.png', import.meta.url).href,
  },
  {
    id: 'team',
    category: 'productivity',
    name: 'Team',
    description: 'Delegate work to agents',
    logo: new URL('../../../../../../../layers/agent/po-team/store/icon.png', import.meta.url).href,
  },
  {
    id: 'browser',
    category: 'productivity',
    name: 'Browser',
    description: 'Explore the web',
    logo: new URL('../../../../../../../layers/web/po-browse/store/icon.png', import.meta.url).href,
  },
  {
    id: 'video-editor',
    category: 'creative',
    name: 'Video editor',
    description: 'Preview and render clips',
    logo: new URL('../../../../../../../layers/dev/po-video-editor/store/icon.png', import.meta.url).href,
  },
  {
    id: 'design',
    category: 'creative',
    name: 'Design',
    description: 'Preview your design system',
    logo: new URL('../../../../../../../layers/dev/po-style-system/store/icon.png', import.meta.url).href,
  },
  {
    id: 'source-control',
    category: 'development',
    name: 'Git',
    description: 'Work with repositories',
    logo: new URL('../../../../../../../layers/dev/po-git/store/icon.png', import.meta.url).href,
  },
  {
    id: 'calendar',
    category: 'productivity',
    name: 'Schedule',
    description: 'Plan recurring work',
    logo: new URL('../../../../../../../layers/automation/po-calendar/store/icon.png', import.meta.url).href,
  },
  {
    id: 'template-3d',
    category: 'other',
    name: '3D Studio',
    description: 'Arrange a 3D workspace',
    logo: new URL('../../../../../../../layers/ui/po-template-3d/store/icon.png', import.meta.url).href,
  },
  {
    id: 'workflow',
    category: 'productivity',
    name: 'Workflows',
    description: 'Run repeatable steps',
    logo: new URL('../../../../../../../layers/automation/po-workflow/store/icon.png', import.meta.url).href,
  },
] as const;
const categories = ['creative', 'productivity', 'development', 'other'];
const entries: PluginEntry[] = cards.map((card, index) => ({
  ...card,
  publisher: 'Po',
  source: 'po',
  icon: 'puzzle',
  install: index === 6 ? 'available' : 'installed',
  setup: 'none',
  inPresets: index < 6 ? ['copilot'] : [],
}));
const noop = () => undefined;
export function CatalogTarget({
  screen,
  scheme,
  scopeSwitch,
}: {
  screen: string;
  scheme: 'light' | 'dark';
  scopeSwitch: ReactNode;
}) {
  const [tab, setTab] = useState<PluginsTab>(['Discover', 'Search'].includes(screen) ? 'discover' : 'installed');
  const [category, setCategory] = useState(ALL_CATEGORIES);
  const [query, setQuery] = useState(screen === 'Search' ? 'video' : '');
  const installed: PluginEntry[] =
    screen === 'Empty'
      ? []
      : [
          ...entries.filter((p) => p.install === 'installed'),
          { ...entries[2]!, id: 'local:team', localPluginId: 'team', category: BUILTIN_CATEGORY },
          { ...entries[3]!, id: 'ext:browser', source: 'claude' },
        ];
  const plugins = filterEntries(
    tab === 'installed' ? installed : entries,
    query,
    category === MADE_BY_PO_CATEGORY ? ALL_CATEGORIES : category,
    ALL_CATEGORIES,
    EXTERNAL_CATEGORY,
  );
  const changeTab = (next: PluginsTab) => {
    setTab(next);
    setCategory(ALL_CATEGORIES);
    setQuery('');
  };
  const props = {
    plugins,
    category,
    categories,
    onCategoryChange: setCategory,
    query,
    onQueryChange: setQuery,
    searchInHeader: true,
    hideScopeSwitch: true,
    scope: WORKSPACE_SCOPE,
    scopes: SCOPES,
    onScopeChange: noop,
    destination: '',
    offline: screen === 'Offline',
    status: screen === 'Loading' ? ('loading' as const) : ('ready' as const),
    onOpen: noop,
    onTurnOn: noop,
    onInstall: noop,
  };
  return (
    <div style={themeStyle(scheme)} className="relative min-h-screen w-screen bg-po-bg text-base text-po-hi">
      <PluginsPageView
        tab={tab}
        onTabChange={changeTab}
        scopeSwitch={scopeSwitch}
        search={<CatalogSearch query={query} onQueryChange={setQuery} />}
        installed={
          <PluginCatalogView
            {...props}
            mode="installed"
            onPresets={() => changeTab('presets')}
            onBrowseDiscover={() => changeTab('discover')}
          />
        }
        discover={<PluginCatalogView {...props} mode="discover" />}
        presets={<p>Presets</p>}
      />
    </div>
  );
}
