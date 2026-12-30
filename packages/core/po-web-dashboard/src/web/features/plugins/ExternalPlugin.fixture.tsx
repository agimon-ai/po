import { useState } from 'react';

import { ExternalPluginView } from './ExternalPluginView';
import type { ExternalTab } from './ExternalPluginView';

export function Reader() {
  const [tab, setTab] = useState<ExternalTab>('technical');
  const [domains, setDomains] = useState<string[] | null>(['research']);
  return (
    <ExternalPluginView
      plugin={{
        id: 'ext:Reader',
        name: 'Reader',
        description: 'Read project documents.',
        category: 'Codex and Claude',
        icon: 'puzzle',
        publisher: 'Claude Code',
        source: 'external',
        install: 'installed',
        setup: 'none',
        inPresets: [],
      }}
      tab={tab}
      onTabChange={setTab}
      uploaded={false}
      skills={[]}
      hooks={0}
      domains={['research']}
      inDomains={domains ?? []}
      enabled={domains !== null}
      scopeNote="Editing this computer."
      servers={[]}
      serversNote=""
      canCheck={false}
      onBack={() => setTab('information')}
      onToggleDomain={(name, on) => setDomains(on ? [name] : null)}
      onEverywhere={() => setDomains([])}
      onTurnOff={() => setDomains(null)}
      onCheckServers={() => undefined}
      onSignIn={() => undefined}
      onAddKey={() => undefined}
      onSaveKeys={() => undefined}
      onCloseKey={() => undefined}
    />
  );
}
