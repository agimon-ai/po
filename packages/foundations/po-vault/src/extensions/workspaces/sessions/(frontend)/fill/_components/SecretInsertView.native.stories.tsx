import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type { SavedSecret, SecretPickerViewProps } from '../../../../../../types/vaultSecrets';
import { EMPTY_SECRET_DRAFT, secretNameOf } from '../_lib/secretModel';
import { SecretInsertView } from './SecretInsertView.native';
import { fixtureDraft, fixtureSecrets } from './secretPicker.fixture';

interface TargetProps {
  scheme?: 'light' | 'dark';
  secrets?: readonly SavedSecret[] | 'loading';
  error?: string;
  account?: boolean;
  mode?: SecretPickerViewProps['mode'];
  filled?: boolean;
}

function Target({
  scheme = 'dark',
  secrets = fixtureSecrets,
  error,
  account = false,
  mode: initialMode = 'pick',
  filled = false,
}: TargetProps) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [mode, setMode] = useState(initialMode);
  const [draft, setDraft] = useState(filled ? fixtureDraft : EMPTY_SECRET_DRAFT);
  const [shareNew, setShareNew] = useState(false);
  return (
    <PoNativeProvider>
      <ScrollView style={{ width: 393, height: 852 }} contentContainerStyle={{ padding: 16 }}>
        <SecretInsertView
          {...(secrets === 'loading' ? {} : { secrets })}
          {...(error ? { error } : {})}
          account={account}
          mode={mode}
          draft={draft}
          shareNew={shareNew}
          busy={false}
          onPick={() => undefined}
          onAdd={() => setMode('add')}
          onBack={() => setMode('pick')}
          onDraftChange={(field, value) =>
            setDraft((current) => ({ ...current, [field]: field === 'name' ? secretNameOf(value) : value }))
          }
          onShareNewChange={setShareNew}
          onSubmit={() => setMode('pick')}
          onRetry={() => undefined}
        />
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = { title: 'Vault/Composer secret (native)', component: Target, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Pick = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Empty = { render: () => <Target secrets={[]} /> };
export const Add = { render: () => <Target mode="add" filled account /> };
