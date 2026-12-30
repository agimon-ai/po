import { type ReactNode, useState } from 'react';

import type { PluginScope, PresetSummary } from '../../../types/plugins';
import { ScopeSwitch } from '../../components/ScopeSwitch';
import {
  HOST_PRESETS,
  HOST_SCOPE,
  PLUGINS,
  SCOPES,
  useDocumentTheme,
  WORKSPACE_PRESETS,
  WORKSPACE_SCOPE,
} from './plugins.fixture';
import { PluginsPageView } from './PluginsPageView';
import { type BlockedPresetChange, PresetEditorView } from './PresetEditorView';

export function PresetStory({
  scopeSwitch,
  dark,
  scope: initialScope = HOST_SCOPE,
  presets,
  status = 'ready',
  draft,
  blocked,
  conflict,
  deleting,
  highlightedPreset,
}: {
  scopeSwitch?: ReactNode;
  dark?: boolean;
  scope?: PluginScope;
  presets?: readonly PresetSummary[];
  status?: 'loading' | 'ready' | 'error';
  draft?: { name: string; error?: string; renaming?: string };
  blocked?: BlockedPresetChange;
  conflict?: boolean;
  deleting?: string;
  highlightedPreset?: string;
}) {
  useDocumentTheme(dark ? 'dark' : 'light');
  const [scope, setScope] = useState(initialScope);
  return (
    <PluginsPageView
      tab="presets"
      onTabChange={() => undefined}
      scopeSwitch={scopeSwitch ?? <ScopeSwitch scope={scope} scopes={SCOPES} onScopeChange={setScope} />}
      installed={null}
      discover={null}
      library={null}
      presets={
        <PresetEditorView
          scope={scope}
          scopes={SCOPES}
          onScopeChange={setScope}
          presets={presets ?? (scope.kind === 'host' ? HOST_PRESETS : WORKSPACE_PRESETS)}
          plugins={PLUGINS}
          status={status}
          error={status === 'error' ? 'Studio Mac took too long to answer.' : undefined}
          draft={draft}
          blocked={blocked}
          conflict={conflict}
          deleting={deleting}
          highlightedPreset={highlightedPreset}
          hideScopeSwitch
          onConfirmDelete={() => undefined}
          onCancelDelete={() => undefined}
          onDraftChange={() => undefined}
          onStartCreate={() => undefined}
          onCreate={() => undefined}
          onCancelCreate={() => undefined}
          onRename={() => undefined}
          onDelete={() => undefined}
          onMakeDefault={() => undefined}
          onOpenPlugin={() => undefined}
          onDismissBlocked={() => undefined}
          onRetry={() => undefined}
        />
      }
    />
  );
}
const ids = Array.from({ length: 15 }, (_, i) => PLUGINS[i]?.id ?? 'plugin-' + i);
const presets: PresetSummary[] = [
  {
    name: 'copilot',
    description: 'General-purpose coding with delegation and feedback.',
    pluginIds: ids,
    isDefault: true,
  },
  {
    name: 'minimal',
    description: 'Terminal delegation and persistent tasks.',
    pluginIds: ids.slice(0, 3),
    isDefault: false,
  },
  { name: 'examples', description: 'Start without plugins.', pluginIds: [], isDefault: false },
];
export function PresetsTarget({
  screen,
  scheme,
  scopeSwitch,
}: {
  screen: string;
  scheme: 'light' | 'dark';
  scopeSwitch: ReactNode;
}) {
  return (
    <PresetStory
      dark={scheme === 'dark'}
      scope={WORKSPACE_SCOPE}
      scopeSwitch={scopeSwitch}
      presets={presets}
      conflict={screen === 'Conflict'}
    />
  );
}
