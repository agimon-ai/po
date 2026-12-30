interface Item {
  id: string;
  label: string;
  detail: string;
  path: string;
  reason?: string;
  disabled?: boolean;
}

/** Story data only. Both directories show the same paired computer and workspace, not a live settings index. */
export function settingsDirectoryFixture(
  platform: 'web' | 'mobile',
  query = '',
  context: 'online' | 'offline' | 'all' | 'cloud' = 'online',
): { id: string; label: string; items: Item[] }[] {
  const mobile = platform === 'mobile';
  const device = mobile ? 'This phone' : 'This browser';
  // The host drawer's choice: a paired computer or, once signed in, Po Cloud. 'all' selects no host.
  const cloud = context === 'cloud';
  const host = cloud ? 'Po Cloud' : 'Studio Mac';
  const workspace = 'sample-site';
  const terms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const groups: { id: string; label: string; items: Item[] }[] = [];

  function group(id: string, label: string, owner: string, rows: (Item & { aliases?: string })[]) {
    const computerOwned = id === 'host' || id === 'workspace';
    if (computerOwned && context === 'all') return;
    const items = rows.flatMap(({ aliases = '', ...row }) => {
      const path = `${owner} › ${row.path}`;
      const text = `${row.label} ${row.detail} ${path} ${aliases}`.toLowerCase();
      if (!terms.every((term) => text.includes(term))) return [];
      return [
        {
          ...row,
          path,
          ...(computerOwned && context === 'offline' ? { disabled: true, reason: 'Studio Mac is offline.' } : {}),
        },
      ];
    });
    if (items.length) groups.push({ id, label, items });
  }

  // Option B: Global, Host, Workspace, then this device. Plugins configure on the Plugins page.
  group('account', 'Global', 'Global', [
    ...(mobile
      ? [
          {
            id: 'account',
            label: 'Account and recovery',
            detail: 'Sign in to Po and recover access.',
            path: 'Account',
            aliases: 'login sign out',
          },
        ]
      : []),
    {
      id: 'global',
      label: 'Account & preferences',
      detail: 'Your name, voice language and default modes, shared by all your computers.',
      path: 'Account & preferences',
      aliases: 'portable preferences settings yaml name modes',
      ...(!mobile ? { reason: 'Read-only here. Edit in your signed-in Po account.' } : {}),
    },
  ]);
  group('host', cloud ? host : `Host · ${host}`, host, [
    {
      id: 'providers',
      label: 'Model providers',
      detail: 'Connect the accounts Po uses for models.',
      path: 'Providers',
      aliases: 'openai anthropic claude gemini api key sign in login',
    },
    {
      id: 'extensions',
      label: 'Plugins',
      detail: 'Presets for new sessions, and the Codex and Claude plugins sessions can load.',
      path: mobile ? 'Plugins › Presets' : 'Plugins',
      aliases: 'new session defaults presets codex claude plugins marketplace',
    },
    { id: 'devices', label: 'Devices', detail: 'Device names and where voice is active', path: 'Devices' },
    {
      id: 'images',
      label: 'Images',
      detail: 'Resize pictures before sending them to a model.',
      path: 'Images',
      aliases: 'attachments photos dimensions resize size',
    },
    {
      id: 'voice',
      label: 'Voice',
      detail: 'How Po listens and talks on this computer.',
      path: 'Voice',
      aliases: 'speech microphone talk',
    },
    ...(mobile
      ? [
          { id: 'mcp', label: 'MCP servers', detail: 'Connections to external tools', path: 'MCP servers' },
          // Po Cloud has no remote access for this phone to manage (settingsApi readRemote).
          ...(cloud
            ? []
            : [
                {
                  id: 'remote',
                  label: 'Remote control',
                  detail: 'Reach this computer from another device.',
                  path: 'Remote control',
                  aliases: 'remote access tunnel',
                },
              ]),
          {
            id: 'metrics',
            label: 'Metrics',
            detail: 'Token use and recurring failures',
            path: 'Metrics',
            aliases: 'usage diagnostics',
          },
        ]
      : []),
    // Individual plugin hits do not push fixed menu entries down as more plugins are installed.
    ...(terms.length
      ? [
          {
            id: 'image-gen',
            label: 'Image maker',
            detail: 'Manage the picture-making plugin.',
            path: 'Plugins › Image maker',
            aliases: 'image generation generate pictures chatgpt',
          },
          {
            id: 'agent-models',
            label: 'Agent models',
            detail: 'Choose models and thinking levels for Team helpers.',
            path: 'Plugins › Team › Settings',
            aliases: 'plugin subagent default model',
            ...(mobile ? { disabled: true, reason: 'Open Team in Plugins on the web to change agent models.' } : {}),
          },
        ]
      : []),
  ]);
  group('workspace', `Workspace · ${workspace}`, `${host} › ${workspace}`, [
    {
      id: 'defaults',
      label: 'Workspace defaults',
      detail: 'Override the preset, domains and profile for new sessions in this workspace.',
      path: 'Defaults',
      aliases: 'new session defaults repository project',
    },
  ]);
  group('device', device, device, [
    {
      id: 'appearance',
      label: 'Appearance',
      detail: 'Theme, background and layout. Each part names where it is saved.',
      path: 'Appearance',
      aliases: 'dark mode light colour color display theme background layout template',
    },
    {
      id: 'language',
      label: 'Language',
      detail: `The language Po uses on ${mobile ? 'this phone' : 'this browser'}.`,
      path: 'Language',
      aliases: 'locale translation',
    },
    {
      id: 'notifications',
      label: 'Notifications',
      detail: 'Session alerts',
      path: 'Notifications',
      aliases: 'push alerts',
      ...(mobile
        ? { disabled: true, reason: 'Alerts appear inside Po. Phone notifications are not available yet.' }
        : {}),
    },
    ...(mobile
      ? [
          {
            id: 'computers',
            label: 'Computers',
            detail: 'The computers this phone can reach.',
            path: 'Computers',
            aliases: 'hosts pair',
          },
        ]
      : []),
  ]);
  return groups;
}
