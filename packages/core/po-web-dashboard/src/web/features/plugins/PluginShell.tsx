import { useT } from '@agimon-ai/po-core/web';
import { ArrowLeftIcon, Button, TabsList, TabsTrigger } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { PluginEntry } from '../../../types/plugins';
import { PluginMark } from './PluginMark';
export function PluginHeader({
  plugin,
  backLabel,
  onBack,
  scopeSwitch,
  status,
  source,
}: {
  plugin: PluginEntry;
  backLabel?: string | undefined;
  onBack: () => void;
  scopeSwitch: ReactNode;
  status: ReactNode;
  source: ReactNode;
}) {
  const t = useT();
  return (
    <header className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-po-border bg-po-panel px-4 py-3 sm:px-8">
        <Button variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden className="h-3.5 w-3.5" />
          {backLabel ?? t('webDashboard.plugins.title', 'Plugins')}
        </Button>
        {scopeSwitch}
      </div>
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-4 px-4 wrap-anywhere sm:px-10">
        <PluginMark icon={plugin.icon} logo={plugin.logo} mark={plugin.mark} size="lg" />
        <div className="min-w-0 flex-1 basis-40">
          <span className="text-sm text-po-dim">{source}</span>
          <h1 className="text-3xl font-semibold">{plugin.name}</h1>
          {plugin.description && <p className="text-po-text">{plugin.description}</p>}
        </div>
        <div className="max-w-full text-right sm:max-w-sm">{status}</div>
      </div>
    </header>
  );
}

export function PluginTabs({ attention }: { attention?: ReactNode }) {
  const t = useT();
  const tabs = [
    { value: 'information', label: t('webDashboard.plugins.detail.information', 'Information') },
    { value: 'technical', label: t('webDashboard.plugins.detail.technicalTab', 'Technical') },
    { value: 'settings', label: t('webDashboard.plugins.detail.settings', 'Settings') },
  ];
  return (
    <TabsList
      aria-label={t('webDashboard.plugins.detail.tabs', 'Plugin details')}
      className="flex-wrap border-b border-po-border"
    >
      {tabs.map(({ value, label }) => (
        <TabsTrigger
          key={value}
          value={value}
          className="min-h-11 px-3 text-sm text-po-hi focus-visible:ring-po-green data-[state=active]:border-b-2 data-[state=active]:border-po-green data-[state=active]:bg-transparent motion-reduce:transition-none"
        >
          {label}
          {value === 'settings' && attention}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

export function PluginContextState({
  scopeSwitch,
  scope,
  host,
  onBack,
  onRetry,
  onViewHost,
  loading,
}: {
  scopeSwitch: ReactNode;
  scope: string;
  host: string;
  onBack: () => void;
  onRetry: () => void;
  onViewHost: () => void;
  loading: boolean;
}) {
  const t = useT();
  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 text-sm text-po-text">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" className="min-h-11" onClick={onBack}>
          <ArrowLeftIcon aria-hidden className="h-3.5 w-3.5" />
          {t('webDashboard.plugins.title', 'Plugins')}
        </Button>
        {scopeSwitch}
      </div>
      {loading ? (
        <p role="status">{t('webDashboard.plugins.detail.loading', 'Loading plugins for {scope}…', { scope })}</p>
      ) : (
        <section className="space-y-4">
          <h1 className="text-lg font-semibold text-po-hi">
            {t('webDashboard.plugins.detail.missingWorkspace', '{scope} is unavailable', { scope })}
          </h1>
          <p>
            {t(
              'webDashboard.plugins.detail.lost',
              'No changes were made. You can retry or view settings for this computer.',
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11" onClick={onRetry}>
              {t('webDashboard.plugins.detail.tryAgain', 'Retry')}
            </Button>
            <Button className="min-h-11" onClick={onViewHost}>
              {t('webDashboard.plugins.detail.viewHost', 'View {host}', { host })}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
