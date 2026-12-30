import { applyTheme, builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState, type CSSProperties } from 'react';

import { DEFAULTS, DEVELOPMENT, fixture, STAGING, THREE } from './environmentSettings.fixtures';
import { EnvironmentVariables } from './EnvironmentVariables';
import { EnvironmentView } from './EnvironmentView';
import type { EnvironmentSettingsModel } from './useEnvironmentSettings';

// Local presentation state only. No API, store, router or credentials are simulated.
function Frame({ seed = fixture() }: { seed?: EnvironmentSettingsModel }) {
  const [newKey, setNewKey] = useState(seed.newKey);
  const [newLabel, setNewLabel] = useState(seed.newLabel);
  const [renaming, setRenaming] = useState(seed.renaming);
  const [confirmDelete, setConfirmDelete] = useState(seed.confirmDelete);
  const dark = typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  const model = {
    ...seed,
    newKey,
    setNewKey,
    newLabel,
    setNewLabel,
    renaming,
    setRenaming: (next: typeof renaming) => {
      setRenaming(next);
      setConfirmDelete(undefined);
    },
    confirmDelete,
    setConfirmDelete: (next: string | undefined) => {
      setConfirmDelete(next);
      setRenaming(undefined);
    },
  };
  return (
    <div
      style={themeCssVariables(theme) as CSSProperties}
      className="min-h-screen w-screen min-w-0 bg-po-bg px-4 py-8 font-sans text-po-text sm:px-8"
    >
      <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col">
        <SettingsPage>
          <SettingsHeader>
            <SettingsTitle>Environments</SettingsTitle>
            <SettingsDescription>
              Name your environments and pick the default every session starts on.
            </SettingsDescription>
          </SettingsHeader>
          <EnvironmentView model={model} />
        </SettingsPage>
      </div>
    </div>
  );
}
const meta = { title: 'Environment/Settings', component: EnvironmentView, tags: ['style-system'] };
export default meta;
export const Playground = { render: () => <Frame /> };
export const ThreeEnvironments = { render: () => <Frame seed={fixture(THREE)} /> };
export const Renaming = {
  render: () => <Frame seed={fixture(THREE, { renaming: { id: STAGING.id, label: 'Staging (EU)' } })} />,
};
export const ConfirmDelete = { render: () => <Frame seed={fixture(THREE, { confirmDelete: STAGING.id })} /> };
export const SwitchingDefault = { render: () => <Frame seed={fixture(DEFAULTS, { busy: 'default:env-prod' })} /> };
export const Adding = {
  render: () => <Frame seed={fixture(DEFAULTS, { newKey: 'staging', newLabel: 'Staging', busy: 'create' })} />,
};
export const Added = {
  render: () => <Frame seed={fixture(THREE, { notice: { tone: 'success', text: `Added ${STAGING.label}.` } })} />,
};
export const Conflict = {
  render: () => (
    <Frame
      seed={fixture(DEFAULTS, {
        notice: { tone: 'error', text: 'Environments changed since you loaded them. Reload and try again.' },
      })}
    />
  ),
};
export const DuplicateKey = {
  render: () => (
    <Frame
      seed={fixture(DEFAULTS, {
        newKey: DEVELOPMENT.key,
        newLabel: 'Dev 2',
        notice: { tone: 'error', text: 'An environment with the key "development" already exists.' },
      })}
    />
  ),
};
export const Loading = { render: () => <Frame seed={fixture(DEFAULTS, { state: { status: 'loading' } })} /> };
export const Error = {
  render: () => (
    <Frame seed={fixture(DEFAULTS, { state: { status: 'error', error: 'Po did not answer. Try again.' } })} />
  ),
};
export const Unavailable = { render: () => <Frame seed={fixture(DEFAULTS, { state: { status: 'unavailable' } })} /> };

function VariableTarget({ empty = false }: { empty?: boolean }) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme('po-nord-dark')!, document.documentElement);
  }, []);
  const [variables, setVariables] = useState(
    empty
      ? []
      : [
          { name: 'API_BASE_URL', value: 'https://api.example.com' },
          { name: 'DEBUG', value: 'true' },
          { name: 'NODE_ENV', value: 'development' },
        ],
  );
  return (
    <div className="min-h-screen w-screen bg-po-bg p-4 font-sans text-po-text sm:p-8">
      <div className="mx-auto max-w-5xl">
        <EnvironmentVariables
          profile="Development"
          variables={variables}
          disabled={false}
          t={(_, text) => text}
          save={async (next) => {
            setVariables(next);
            return true;
          }}
        />
      </div>
    </div>
  );
}
export const Variables = { tags: ['mockup'], render: () => <VariableTarget /> };
export const EmptyVariables = { tags: ['mockup'], render: () => <VariableTarget empty /> };
