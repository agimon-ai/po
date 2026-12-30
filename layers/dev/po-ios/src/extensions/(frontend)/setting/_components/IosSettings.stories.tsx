import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { SettingsDescription, SettingsTitle } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

import type { IosSettingsDraft } from '../../../../types/iosSettings';
import {
  fixturePhoneUdid,
  fixtureStatus,
  settingsDefaults,
  settingsMockupNotice,
  settingsSaveNotice,
  settingsStates,
  type SettingsFixtureState,
} from './iosSettings.fixture';
import { IosSettingsView } from './IosSettingsView';

function Target({
  state = 'ready',
  dark = false,
  signingChecked = false,
}: {
  state?: SettingsFixtureState;
  dark?: boolean;
  signingChecked?: boolean;
}) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const initialDirty = ['dirty', 'saving', 'conflict', 'unreachable', 'host-changed'].includes(state);
  const savedBase: IosSettingsDraft = {
    ...settingsDefaults,
    maxRunning: state === 'host-changed' ? '3' : settingsDefaults.maxRunning,
    availability: { [fixturePhoneUdid]: 'available' },
  };
  const initial: IosSettingsDraft = {
    ...savedBase,
    teamId: initialDirty ? 'FGHIJ67890' : settingsDefaults.teamId,
  };
  const [draft, setDraft] = useState(initial);
  const [dirty, setDirty] = useState(initialDirty);
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'warning' | 'error' }>();
  const activeNotice =
    notice ??
    (signingChecked ? { text: 'Signing checked (fixture only).', tone: 'info' as const } : settingsStates[state]);
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6">
      <IosSettingsView
        draft={draft}
        savedDraft={savedBase}
        status={state === 'unreachable' ? undefined : fixtureStatus}
        loading={state === 'loading'}
        saving={state === 'saving'}
        dirty={dirty}
        conflict={state === 'conflict'}
        notice={{ text: `${settingsMockupNotice} ${activeNotice.text}`, tone: activeNotice.tone }}
        onChange={(key, value) => {
          setDraft((current) => ({ ...current, [key]: value }));
          setDirty(true);
          setNotice(settingsStates.dirty);
        }}
        onSave={() => setNotice({ text: settingsSaveNotice, tone: 'info' })}
        onDiscard={() => {
          setDraft(savedBase);
          setDirty(false);
          setNotice({ text: 'Mockup: draft reset. No configuration was written.', tone: 'info' });
        }}
        onReload={() =>
          setNotice({ text: 'Mockup: current settings would be requested. Your draft is unchanged.', tone: 'info' })
        }
      >
        <SettingsTitle className="first-letter:normal-case">iOS</SettingsTitle>
        <SettingsDescription>
          Signing, phone availability and simulator pools for every workspace on this computer.
        </SettingsDescription>
      </IosSettingsView>
    </div>
  );
}

const meta = { title: 'Ios/Settings', component: Target, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target /> };
export const Dark = { render: () => <Target dark /> };
export const Loading = { render: () => <Target state="loading" /> };
export const Dirty = { render: () => <Target state="dirty" /> };
export const Saving = { render: () => <Target state="saving" /> };
export const Conflict = { render: () => <Target state="conflict" /> };
export const HostChanged = { render: () => <Target state="host-changed" /> };
export const Unreachable = { render: () => <Target state="unreachable" /> };
export const SavedPendingActivation = { render: () => <Target state="pending" /> };
export const SigningChecked = { render: () => <Target signingChecked /> };
