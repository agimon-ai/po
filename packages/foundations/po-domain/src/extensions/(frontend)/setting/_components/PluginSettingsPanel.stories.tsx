import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import { domainsFixture, PANEL_DETAIL, PANEL_LABEL, pluginsFixture } from './domainSettings.fixture';
import { PluginSettingsView, type PluginSettingsViewProps, STANDALONE_TAB } from './PluginSettingsPanel';

const noop = () => undefined;
const handlers = {
  onUpload: noop,
  onRetry: noop,
  onNewDomain: noop,
  onToggle: noop,
  onAddPlugins: noop,
  onRemoveFromDomain: noop,
  onDeletePlugin: noop,
  onDeleteDomain: noop,
} satisfies Partial<PluginSettingsViewProps>;

/** The heading the settings host draws above a package's panel, so the story reads as the real page. */
function HostFrame({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen w-screen bg-po-bg px-6 py-8">
      <SettingsPage className="mx-auto max-w-3xl">
        <SettingsHeader>
          <SettingsTitle>{PANEL_LABEL}</SettingsTitle>
          <SettingsDescription>{PANEL_DETAIL}</SettingsDescription>
        </SettingsHeader>
        {children}
      </SettingsPage>
    </div>
  );
}

/** Owns the selected tab so a story can be clicked through. */
function Stateful(
  props: Omit<PluginSettingsViewProps, 'selected' | 'onSelect' | keyof typeof handlers> & {
    initial: string;
  },
) {
  const [selected, setSelected] = useState(props.initial);
  return (
    <HostFrame>
      <PluginSettingsView {...props} selected={selected} onSelect={setSelected} {...handlers} />
    </HostFrame>
  );
}

const meta = {
  title: 'Domain/Settings/Plugins',
  component: PluginSettingsView,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** design is open: it shares superpowers with coding, and figma is switched off. */
export const Playground = {
  render: () => (
    <Stateful status={{ kind: 'ready' }} domains={domainsFixture} plugins={pluginsFixture} initial="design" />
  ),
};

export const StandaloneSelected = {
  render: () => (
    <Stateful status={{ kind: 'ready' }} domains={domainsFixture} plugins={pluginsFixture} initial={STANDALONE_TAB} />
  ),
};

export const EmptyDomain = {
  render: () => (
    <Stateful status={{ kind: 'ready' }} domains={domainsFixture} plugins={pluginsFixture} initial="research" />
  ),
};

export const Empty = {
  render: () => <Stateful status={{ kind: 'ready' }} domains={[]} plugins={[]} initial={STANDALONE_TAB} />,
};

export const Loading = {
  render: () => <Stateful status={{ kind: 'loading' }} domains={[]} plugins={[]} initial={STANDALONE_TAB} />,
};

export const ReadFailed = {
  render: () => (
    <Stateful
      status={{ kind: 'error', error: '~/.po/domains.yaml line 4: domains.coding.plugins must be an array.' }}
      domains={[]}
      plugins={[]}
      initial={STANDALONE_TAB}
    />
  ),
};
