import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

export type PluginsTab = 'installed' | 'discover' | 'presets' | 'library';

/** The Plugins page the rail opens: Discover and Installed share navigation; the library owns its header. */
export function PluginsPageView({
  search,
  notices,
  renderPageHeader,
  tab,
  onTabChange,
  installedCount,
  installedAttention = 0,
  scopeSwitch,
  installed,
  discover,
  presets,
  library,
}: {
  search?: ReactNode;
  notices?: ReactNode;
  renderPageHeader?: WebPluginSlotProps['renderPageHeader'];
  tab: PluginsTab;
  onTabChange: (tab: PluginsTab) => void;
  installedCount?: number;
  installedAttention?: number;
  /** Host/workspace scope switch, shown in the page header on tabs that target a Po scope. */
  scopeSwitch?: ReactNode;
  installed: ReactNode;
  discover: ReactNode;
  presets: ReactNode;
  library?: ReactNode;
}) {
  const t = useT();
  if (tab === 'library')
    return (
      <>
        {notices}
        {library}
      </>
    );
  const title = t('webDashboard.plugins.title', 'Plugins');
  const navigation =
    tab === 'presets' ? (
      <Button variant="ghost" onClick={() => onTabChange('installed')}>
        ‹ {t('webDashboard.plugins.installed', 'Installed')}
      </Button>
    ) : (
      <TabsList aria-label={t('webDashboard.plugins.tabs', 'Plugin sections')} className="gap-2">
        <TabsTrigger value="discover" className="h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium">
          {t('webDashboard.plugins.discover', 'Discover')}
        </TabsTrigger>
        <TabsTrigger value="installed" className="h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium">
          {t('webDashboard.plugins.installed', 'Installed')}
          {installedCount !== undefined && <span className="sr-only">{installedCount}</span>}
          {installedAttention > 0 && (
            <span className="sr-only">
              {t('webDashboard.plugins.attention.count', '{count} to check', { count: installedAttention })}
            </span>
          )}
        </TabsTrigger>
      </TabsList>
    );
  const actions = (
    <>
      {tab !== 'presets' && search}
      {scopeSwitch}
    </>
  );
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => onTabChange(value as PluginsTab)}
      className="min-w-0 text-base text-po-hi"
    >
      {renderPageHeader ? (
        renderPageHeader({ title, navigation, actions })
      ) : (
        <header className="flex flex-wrap items-center gap-2 border-b border-po-border bg-po-panel px-4 py-3 sm:px-8">
          {tab !== 'presets' && <strong className="mr-2 text-xl">{title}</strong>}
          {navigation}
          {actions}
        </header>
      )}
      <div className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6 sm:px-10">
        {notices}
        {tab === 'presets' ? (
          presets
        ) : (
          <>
            <TabsContent value="installed">{installed}</TabsContent>
            <TabsContent value="discover">{discover}</TabsContent>
          </>
        )}
      </div>
    </Tabs>
  );
}
