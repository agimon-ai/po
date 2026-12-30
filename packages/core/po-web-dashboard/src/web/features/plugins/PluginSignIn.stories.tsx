import { useState } from 'react';

import { McpServers } from './ExternalPluginView';
import { themeStyle } from './plugins.fixture';

export default { title: 'Web/Plugins/Plugin sign-in', tags: ['style-system', 'mockup'] };

const targets = [
  { id: 'Work', label: 'Work', account: 'alex@example.com (inherited from Default)' },
  { id: 'Personal', label: 'Personal', account: 'alex@home.example' },
  { id: 'default', label: 'All environments (Default)', account: 'alex@example.com' },
];

function Preview({ initial = 'Work', dark = false }: { initial?: string; dark?: boolean }) {
  const [open, setOpen] = useState(Boolean(initial));
  const [waiting, setWaiting] = useState(false);
  return (
    <div className="min-h-screen bg-po-bg font-sans text-po-text" style={themeStyle(dark ? 'dark' : 'light')}>
      <section className="mx-auto flex max-w-2xl flex-col gap-3 p-4 sm:p-6">
        <McpServers
          servers={[
            {
              name: 'Cloudflare',
              status: 'not-checked',
              missingKeys: [],
              oauthEligible: true,
              pluginOwner: { pluginName: 'cloudflare-tools', pluginId: 'a'.repeat(64) },
            },
          ]}
          serversNote="Checking contacts every server loaded in sample-site, not just this plugin’s servers."
          canCheck
          locked={open}
          onCheckServers={() => {}}
          onAddKey={() => {}}
          onSignIn={() => setOpen(true)}
          {...(open
            ? {
                signIn: {
                  server: 'Cloudflare',
                  targets,
                  initial: targets.find((item) => item.label === initial)?.id ?? 'Work',
                  sessionLabel: 'Work',
                  waiting,
                  onConfirm: () => setWaiting(true),
                  onCancel: () => {
                    setOpen(false);
                    setWaiting(false);
                  },
                },
              }
            : {})}
        />
      </section>
    </div>
  );
}

export const Playground = { render: () => <Preview initial="" /> };
export const Named = { render: () => <Preview /> };
export const Shared = { render: () => <Preview initial="All environments (Default)" /> };
export const Narrow = { render: () => <Preview initial="All environments (Default)" dark /> };
