import { fontOf } from '@agimon-ai/po-native-components';
import { DialogSheet } from '@agimon-ai/po-native-dashboard';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from '../screens/designFrame';

type Method = 'input' | 'editor' | 'select';

// The approved presentation with local story state, never protocol or production stores.
function AskTarget({ method = 'input', scheme = 'dark' }: { method?: Method; scheme?: DesignScheme }) {
  const [value, setValue] = useState(
    method === 'editor' ? 'Keep replies short.\nAsk before publishing.' : 'Quiet mornings',
  );
  const [outcome, setOutcome] = useState<string>();
  const title =
    method === 'editor'
      ? 'How would you like Po to work?'
      : method === 'select'
        ? 'Which approach would you like?'
        : 'What would you like to call this session?';
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <View style={styles.conversation}>
          <Text style={styles.heading}>Your session</Text>
          <Text style={styles.prose}>Po has one question before continuing. Whenever you are ready.</Text>
        </View>
        {outcome ? (
          <Text style={styles.outcome} accessibilityLiveRegion="polite">
            {outcome}
          </Text>
        ) : (
          <DialogSheet
            ask={{
              id: `design-${method}`,
              method,
              title,
              placeholder: method === 'editor' ? 'Your preferences' : 'Session name',
              options: [
                { id: 'smallest change', label: 'Smallest change' },
                { id: 'full review', label: 'Full review' },
              ],
            }}
            value={value}
            onChangeValue={setValue}
            onAnswer={(_, reply) => setOutcome(`${method === 'select' ? 'Your choice' : 'Your reply'}: ${reply}`)}
            onCancel={() => setOutcome('Question cancelled')}
          />
        )}
        <Text style={styles.hint}>Po will continue after your reply.</Text>
      </View>
    </PhoneFrame>
  );
}

const meta = {
  title: 'Native/Components/Dialog asks',
  component: AskTarget,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <AskTarget /> };
export const InputLight = { render: () => <AskTarget scheme="light" /> };
export const EditorDark = { render: () => <AskTarget method="editor" /> };
export const EditorLight = { render: () => <AskTarget method="editor" scheme="light" /> };
export const SelectDark = { render: () => <AskTarget method="select" /> };
export const SelectLight = { render: () => <AskTarget method="select" scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg, paddingVertical: theme.spacing(5) },
  conversation: { flex: 1, padding: theme.spacing(4), gap: theme.spacing(3) },
  heading: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.lg,
  },
  prose: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  hint: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing(4),
    paddingBottom: theme.spacing(3),
  },
  outcome: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    padding: theme.spacing(4),
  },
}));
