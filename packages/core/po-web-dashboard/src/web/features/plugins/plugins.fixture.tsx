// Story fixtures only: runtime code never imports this file.
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { type CSSProperties, useLayoutEffect } from 'react';

import type { PluginEntry, PluginScope, PresetSummary } from '../../../types/plugins';

export const HOST_SCOPE: PluginScope = { kind: 'host', label: 'Studio Mac', host: 'Studio Mac' };
export const WORKSPACE_SCOPE: PluginScope = { kind: 'workspace', label: 'sample-site', host: 'Studio Mac' };
export const SCOPES: readonly PluginScope[] = [HOST_SCOPE, WORKSPACE_SCOPE];

export const CATEGORIES = ['Create', 'Organise', 'Research', 'Coding'] as const;

export const IMAGE_MAKER: PluginEntry = {
  id: 'image-gen',
  name: 'Image maker',
  description: 'Makes and edits pictures from a short description, using your ChatGPT account.',
  category: 'Create',
  icon: 'image',
  publisher: 'Agimon',
  source: 'po',
  install: 'installed',
  setup: 'needs-setup',
  inPresets: ['Everyday'],
};

export const SCHEDULE: PluginEntry = {
  id: 'calendar',
  name: 'Schedule',
  description: 'Runs a prompt or workflow at a time you pick, once or on repeat.',
  category: 'Organise',
  icon: 'calendar',
  publisher: 'Agimon',
  source: 'po',
  install: 'available',
  setup: 'none',
  inPresets: [],
};

export const PLUGINS: readonly PluginEntry[] = [
  IMAGE_MAKER,
  SCHEDULE,
  {
    id: 'web-search',
    name: 'Web search',
    description: 'Looks things up online and tells you where each fact came from.',
    category: 'Research',
    icon: 'search',
    publisher: 'Agimon',
    source: 'po',
    install: 'installed',
    setup: 'ready',
    inPresets: ['Everyday', 'Research'],
  },
  {
    id: 'team',
    name: 'Team',
    description: 'Lets Po hand parts of a big job to helpers that work at the same time.',
    category: 'Organise',
    icon: 'users',
    publisher: 'Agimon',
    source: 'po',
    install: 'installed',
    setup: 'none',
    inPresets: [],
  },
  {
    id: 'browser',
    name: 'Browser',
    description: 'Opens real web pages, including ones you are signed in to, and fills in forms for you.',
    category: 'Research',
    icon: 'globe',
    publisher: 'Agimon',
    source: 'po',
    install: 'installing',
    setup: 'none',
    inPresets: [],
  },
  {
    id: 'source-control',
    name: 'Git',
    description: 'Works on a separate copy of your project so risky changes never touch your main one.',
    category: 'Coding',
    icon: 'branch',
    publisher: 'Agimon',
    source: 'po',
    install: 'failed',
    setup: 'none',
    inPresets: [],
  },
  {
    id: 'claude:superpowers',
    name: 'Superpowers',
    description: 'Planning, debugging and code review skills.',
    category: 'Coding',
    icon: 'puzzle',
    publisher: 'superpowers-marketplace',
    source: 'claude',
    install: 'installed',
    setup: 'none',
    inPresets: [],
    domains: ['coding', 'design'],
  },
  {
    id: 'claude:linear',
    name: 'Linear',
    description: 'Read and update Linear issues.',
    category: 'Organise',
    icon: 'puzzle',
    publisher: 'claude-plugins-official',
    source: 'claude',
    install: 'installed',
    setup: 'none',
    inPresets: [],
    domains: 'everywhere',
  },
];

export const HOST_PRESETS: readonly PresetSummary[] = [
  {
    name: 'Everyday',
    description: 'Pictures and web search for everyday questions.',
    pluginIds: ['image-gen', 'web-search'],
    isDefault: true,
  },
  {
    name: 'Research',
    description: 'Reading and checking sources.',
    pluginIds: ['web-search', 'browser'],
    isDefault: false,
  },
  { name: 'Writing', description: 'Drafting and editing longer pieces.', pluginIds: [], isDefault: false },
];

/** sample-site keeps its own Everyday (default here) and reads Research from the host. */
export const WORKSPACE_PRESETS: readonly PresetSummary[] = [
  {
    name: 'Everyday',
    description: 'Everyday plus Git and Team for this project.',
    pluginIds: ['image-gen', 'web-search', 'source-control', 'team', 'calendar', 'browser'],
    isDefault: true,
    overridesHost: true,
  },
  {
    name: 'Research',
    description: 'Reading and checking sources.',
    pluginIds: ['web-search', 'browser'],
    isDefault: false,
    inherited: true,
  },
];

export const HOST_DESTINATION = 'Joins Everyday (host default)';
export const WORKSPACE_DESTINATION = 'Joins Everyday (this workspace)';

/** The shipped light or dark theme. Story.fixture's storyTheme('dark') asks for a po-one-dark that doesn't exist. */
export function themeStyle(scheme: 'light' | 'dark'): CSSProperties {
  const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
  return (theme ? { ...themeCssVariables(theme), colorScheme: scheme } : {}) as CSSProperties;
}

/** Dialogs portal to the body, so a dark story themes the document rather than its own frame. */
export function useDocumentTheme(scheme: 'light' | 'dark'): void {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.getAttribute('style');
    for (const [name, value] of Object.entries(themeStyle(scheme)))
      root.style.setProperty(name.startsWith('--') ? name : 'color-scheme', String(value));
    return () => {
      if (previous === null) root.removeAttribute('style');
      else root.setAttribute('style', previous);
    };
  }, [scheme]);
}
