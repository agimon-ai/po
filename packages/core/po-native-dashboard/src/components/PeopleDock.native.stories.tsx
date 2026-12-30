import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { PeopleDock, PeopleJournal } from './PeopleDock';
export const meta = {
  title: 'Native/Session/People dock',
  component: PeopleDock,
  tags: ['style-system', 'mockup', 'native'],
};
export { meta as default };
function Target({ dark = false, locked = false }: { dark?: boolean; locked?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  const [value, onChangeText] = useState('Check with Priya before sharing.');
  return (
    <PoNativeProvider>
      <View style={{ width: 402 }}>
        <PeopleDock
          locked={locked}
          people={{
            value,
            onChangeText,
            selected: true,
            assistantOff: false,
            disabled: false,
            entries: [],
            onSelect: () => {},
            onAttach: () => {},
            onSend: () => onChangeText(''),
          }}
        />
      </View>
    </PoNativeProvider>
  );
}
export const ComposerPeopleOnly = { render: () => <Target /> };
export const ComposerPeopleOnlyDark = { render: () => <Target dark /> };
export const ComposerBlockingApprovalPeopleDock = { render: () => <Target locked /> };
function Journal({ dark = false }: { dark?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <View style={{ width: 402 }}>
        <PeopleJournal
          entries={[
            { id: 'other', author: 'Priya', time: '9:42', text: 'Please check with Ari first.' },
            {
              id: 'own',
              mine: true,
              author: 'You',
              time: '9:44',
              text: 'Ari confirmed. We can ship.',
              share: async () => true,
            },
          ]}
        />
      </View>
    </PoNativeProvider>
  );
}
export const PeopleOnlyAndAuthorShare = { render: () => <Journal /> };
export const PeopleOnlyAndAuthorShareDark = { render: () => <Journal dark /> };
