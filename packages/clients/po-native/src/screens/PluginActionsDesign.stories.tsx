import {
  Button,
  fontOf,
  KebabIcon,
  PlusIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { Composer, TimelineItem } from '@agimon-ai/po-native-dashboard';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';

// Candidate only. Actions update local story state, never a session or a saved prompt.
function Target({ scheme = 'dark', message = false }: { scheme?: DesignScheme; message?: boolean }) {
  const [open, setOpen] = useState(true);
  const [chosen, setChosen] = useState(false);
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <Text style={styles.title}>Your session</Text>
        <View style={styles.transcript}>
          <TimelineItem entry={{ id: 'message-1', role: 'user', text: 'Keep replies short. Ask before publishing.' }} />
          <View style={styles.messageActions}>
            <Button variant="ghost" size="icon-md" accessibilityLabel="Message actions" onPress={() => setOpen(true)}>
              <KebabIcon size={18} color="dim" />
            </Button>
          </View>
          <TimelineItem
            entry={{ id: 'reply-1', role: 'assistant', text: 'I will keep it brief and ask before publishing.' }}
          />
          {chosen ? <Text style={styles.note}>Prompt editor opens here.</Text> : null}
        </View>
        <View style={styles.composerActions}>
          <Button
            variant="ghost"
            size="icon-md"
            accessibilityLabel="More composer actions"
            onPress={() => setOpen(true)}
          >
            <PlusIcon size={18} color="dim" />
          </Button>
        </View>
        <Composer onSend={() => undefined} initialText="" />
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>{message ? 'Message actions' : 'More actions'}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              {message ? <Text style={styles.preview}>Keep replies short. Ask before publishing.</Text> : null}
              <Button
                size="card"
                variant="ghost"
                onPress={() => {
                  setOpen(false);
                  setChosen(true);
                }}
              >
                {message ? 'Save as prompt' : 'Prompt template'}
              </Button>
            </SheetBody>
          </SheetContent>
        </Sheet>
      </View>
    </PhoneFrame>
  );
}

const meta = {
  title: 'Native/Screens/Plugin actions',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Target /> };
export const ComposerLight = { render: () => <Target scheme="light" /> };
export const MessageDark = { render: () => <Target message /> };
export const MessageLight = { render: () => <Target message scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg, paddingTop: theme.spacing(5) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    padding: theme.spacing(4),
  },
  transcript: { flex: 1 },
  messageActions: { alignItems: 'flex-end', paddingHorizontal: theme.spacing(4) },
  composerActions: { alignItems: 'flex-start', paddingHorizontal: theme.spacing(3) },
  preview: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.dim,
    paddingBottom: theme.spacing(3),
  },
  note: { color: theme.colors.dim, padding: theme.spacing(4) },
}));
