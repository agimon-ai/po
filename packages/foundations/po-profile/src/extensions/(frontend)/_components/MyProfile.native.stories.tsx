import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView, useWindowDimensions } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { draftFor, type MyProfileState } from './myProfile.fixtures';
import { MyProfile } from './MyProfile.native';
import type { MyProfileDraft } from './myProfileTypes';

const meta = { title: 'Native/Profile/MyProfile', tags: ['style-system', 'mockup', 'native'] };
export default meta;

function MyProfileStory({ state = 'populated', dark = false }: { state?: MyProfileState; dark?: boolean }) {
  const [draft, setDraft] = useState(() => draftFor(state));
  const [notice, setNotice] = useState('');
  const [invalid, setInvalid] = useState(state === 'validation');
  const { height, width } = useWindowDimensions();
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  const props = {
    draft,
    invalid,
    notice,
    prefilled: state === 'prefilled',
    synced: state === 'synced',
    status:
      state === 'saving' || state === 'conflict' || state === 'unavailable' || state === 'loading'
        ? state
        : ('idle' as const),
    onChange: (key: keyof MyProfileDraft, value: string) => {
      setDraft((current) => ({ ...current, [key]: value }));
      if (key === 'name') setInvalid(false);
    },
    onSave: () => {
      setInvalid(!draft.name.trim());
      setNotice(draft.name.trim() ? 'Preview only. Saving will be connected after design approval.' : '');
    },
    onRetry: () => setNotice('Preview only. Retry will reconnect to the host.'),
    onChooseImage: () => setNotice('Preview only. Choose an image from your device after integration.'),
    onReviewLatest: () => setNotice('Preview only. Your draft stays here while the latest version is reviewed.'),
    onKeepDraft: () => {},
    onUseLatest: () => {},
    onRemoveImage: () => {},
  };
  return (
    <PoNativeProvider>
      <ScrollView style={{ height, width }} contentContainerStyle={{ flexGrow: 1 }}>
        <MyProfile {...props} />
      </ScrollView>
    </PoNativeProvider>
  );
}
export const Playground = { render: () => <MyProfileStory /> };
export const Empty = { render: () => <MyProfileStory state="empty" /> };
export const Prefilled = { render: () => <MyProfileStory state="prefilled" /> };
export const Saving = { render: () => <MyProfileStory state="saving" /> };
export const ValidationError = { render: () => <MyProfileStory state="validation" /> };
export const Conflict = { render: () => <MyProfileStory state="conflict" /> };
export const Unavailable = { render: () => <MyProfileStory state="unavailable" /> };
export const Loading = { render: () => <MyProfileStory state="loading" /> };
export const LongContent = { render: () => <MyProfileStory state="long" /> };
export const Dark = { render: () => <MyProfileStory dark /> };
export const Synced = { render: () => <MyProfileStory state="synced" /> };
