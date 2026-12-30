/*
 * Design target: objectives on the phone. Po draws the list, the frame and the decision; everything
 * inside the frame is the assistant's own HTML. Mockup only. Render wide: `--width 1290 --height 880`.
 */
import { Badge, Button, fontOf, InfoStrip, ListRow, Panel } from '@agimon-ai/po-native-components';
import { createElement, type ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';

const meta = { title: 'Native/ObjectivesDesign', tags: ['style-system', 'mockup', 'native'] };
export default meta;

const PAGE = `<meta name="viewport" content="width=device-width"><style>body{font:16px system-ui;margin:20px;background:#fff;color:#1c2430}
h1{font-size:44px;margin:0}p{margin:4px 0 24px;color:#5b6675}.b{height:12px;border-radius:6px;background:#2f7d5b;margin:6px 0 18px}</style>
<h1>6 of 10</h1><p>proven follow-ups, four days left</p><b>Mira, 4</b><div class="b" style="width:80%"></div>
<b>Noor, 2</b><div class="b" style="width:40%;background:#b8475a"></div><p>Noor waits for a price list.</p>`;

const Screen = ({
  scheme,
  title,
  detail,
  children,
}: {
  scheme: DesignScheme;
  title: string;
  detail?: string;
  children: ReactNode;
}) => (
  <PhoneFrame scheme={scheme}>
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.title}>{title}</Text>
        {detail ? <Text style={styles.detail}>{detail}</Text> : null}
      </View>
      {children}
    </View>
  </PhoneFrame>
);

const Tile = ({ scheme }: { scheme: DesignScheme }) => (
  <Screen scheme={scheme} title="Home">
    <View style={styles.body}>
      <Panel>
        <ListRow title="Objectives" />
        <ListRow
          title="Raise the target for Mira?"
          description="Asked by Mira · Monday 09:12"
          trailing={<Badge tone="magenta">Needs you</Badge>}
          disclosure
          onPress={() => undefined}
        />
        <ListRow
          title="Sales this week"
          description="Mira, Director of Sales · Today 08:00"
          disclosure
          onPress={() => undefined}
        />
        <ListRow
          title="Why customers stay"
          description="Noor, Support lead · Yesterday 17:10"
          disclosure
          onPress={() => undefined}
        />
      </Panel>
    </View>
  </Screen>
);

const AssistantPage = ({ scheme }: { scheme: DesignScheme }) => (
  <Screen scheme={scheme} title="Sales this week" detail="Made by Mira, Director of Sales · Today 08:00">
    {createElement('iframe', { sandbox: '', title: 'Sales this week', srcDoc: PAGE, style: { flex: 1, border: 0 } })}
  </Screen>
);

const facts = [
  ['Now', '6 a week'],
  ['If you approve', '12 a week'],
  ['Why', 'Twice as many customers asked for a call this week.'],
  ['Evidence', '14 call requests in the booking list, copied Monday 09:10.'],
  ['Who it affects', 'Mira, and the organization target above it.'],
  ['Why it is yours', 'The sales lead may raise a target by up to 20%. This is 100%.'],
  ['To undo it', 'Change the target back. Results already counted stay.'],
] as const;

type Sent = 'open' | 'sending' | 'confirmed' | 'not-sent' | 'checking';
const notes: Record<Sent, string> = {
  open: 'No answer changes nothing. It waits here until you decide.',
  sending: 'Sending your answer.',
  confirmed: 'Approved. The target is now 12 a week.',
  'not-sent': 'Not sent. Nothing was changed.',
  checking: 'The reply was lost. Checking your computer before you try again.',
};

const Actions = ({ sent }: { sent: Sent }) => (
  <View style={styles.actions}>
    {sent === 'confirmed' ? null : (
      <View style={styles.buttons}>
        <Button variant="primary" loading={sent === 'sending'} disabled={sent === 'checking'}>
          {sent === 'not-sent' ? 'Try again' : 'Approve'}
        </Button>
        <Button variant="outline" disabled={sent === 'sending' || sent === 'checking'}>
          Decline
        </Button>
      </View>
    )}
    {sent === 'open' ? <Text style={styles.detail}>{notes.open}</Text> : <InfoStrip message={notes[sent]} />}
  </View>
);

const Decision = ({ scheme }: { scheme: DesignScheme }) => (
  <Screen
    scheme={scheme}
    title="Raise the target for Mira?"
    detail="Verified follow-ups, sales team. Asked by Mira on Monday 09:12."
  >
    <ScrollView style={styles.scroll}>
      <Panel>
        {facts.map(([label, value]) => (
          <View key={label} style={styles.fact}>
            <Text style={styles.detail}>{label}</Text>
            <Text style={styles.value}>{value}</Text>
          </View>
        ))}
      </Panel>
    </ScrollView>
    <Actions sent="open" />
  </Screen>
);

const Flow = ({ scheme }: { scheme: DesignScheme }) => (
  <View style={styles.row}>
    <Tile scheme={scheme} />
    <AssistantPage scheme={scheme} />
    <Decision scheme={scheme} />
  </View>
);

export const Light = { render: () => <Flow scheme="light" /> };
export const Dark = { render: () => <Flow scheme="dark" /> };
export const AnswerStates = {
  render: () => (
    <PhoneFrame scheme="light" height={560}>
      <View style={styles.screen}>
        {(['sending', 'confirmed', 'not-sent', 'checking'] as const).map((sent) => (
          <Actions key={sent} sent={sent} />
        ))}
      </View>
    </PhoneFrame>
  ),
};

const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: 'row', gap: 24, padding: 12 },
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: { paddingHorizontal: 16, paddingTop: 24, paddingBottom: 12, gap: 2 },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    color: theme.colors.hi,
  },
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  value: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  body: { paddingHorizontal: 16 },
  scroll: { flex: 1, paddingHorizontal: 16 },
  fact: { paddingHorizontal: 16, paddingVertical: 10, gap: 2 },
  actions: { padding: 16, gap: 10 },
  buttons: { flexDirection: 'row', gap: 12 },
}));
