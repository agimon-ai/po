import { useState } from 'react';

import type { PluginEntry } from '../../../types/plugins';
import { AgentPluginUpdateView } from './AgentPluginUpdateView';
import { ExternalPluginView } from './ExternalPluginView';
import { themeStyle, useDocumentTheme } from './plugins.fixture';

const plugin: PluginEntry = {
  id: 'ext:writing-tools@po',
  name: 'writing-tools@po',
  description: 'Skills and agents for drafting and editing.',
  category: 'Codex and Claude',
  icon: 'puzzle',
  publisher: 'po',
  source: 'external',
  install: 'installed',
  setup: 'none',
  inPresets: [],
  domains: ['writing'],
};

/** Real views with fixed data only. The preview never sends an update. */
function AgentPluginUpdateTarget({ dark = true, confirm = false }: { dark?: boolean; confirm?: boolean }) {
  const [open, setOpen] = useState(confirm);
  const scheme = dark ? 'dark' : 'light';
  useDocumentTheme(scheme);
  return (
    <div className="min-h-screen bg-po-bg p-4 font-sans text-po-text sm:p-6" style={themeStyle(scheme)}>
      <div className="mx-auto max-w-3xl">
        <ExternalPluginView
          plugin={plugin}
          version="1.0.0"
          uploaded={false}
          skills={['draft', 'edit']}
          hooks={0}
          domains={['writing']}
          inDomains={['writing']}
          enabled
          scopeNote="Editing Studio Mac. sample-site can keep its own."
          servers={[]}
          serversNote=""
          canCheck={false}
          onBack={() => undefined}
          onToggleDomain={() => undefined}
          onEverywhere={() => undefined}
          onTurnOff={() => undefined}
          onCheckServers={() => undefined}
          onSignIn={() => undefined}
          onAddKey={() => undefined}
          onSaveKeys={() => undefined}
          onCloseKey={() => undefined}
          marketplaceUpdate={
            <AgentPluginUpdateView
              name={plugin.name}
              installedVersion="1.0.0"
              version="2.0.0"
              {...(open
                ? {
                    review: {
                      installedVersion: '1.0.0',
                      version: '2.0.0',
                      scopeLabel: 'Studio Mac',
                      origin: 'po.example.test',
                    },
                  }
                : {})}
              onReview={() => setOpen(true)}
              onCancel={() => setOpen(false)}
              onConfirm={() => setOpen(false)}
            />
          }
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Web/Plugins/Agent plugin update',
  component: AgentPluginUpdateTarget,
  tags: ['style-system', 'web'],
};
export default meta;
export const Playground = { render: () => <AgentPluginUpdateTarget /> };
export const ConfirmUpdate = { render: () => <AgentPluginUpdateTarget confirm /> };
export const Light = { render: () => <AgentPluginUpdateTarget dark={false} confirm /> };
export const Narrow = { render: () => <AgentPluginUpdateTarget confirm /> };
