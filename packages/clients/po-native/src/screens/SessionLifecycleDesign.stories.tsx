import { Button, fontOf, Input } from '@agimon-ai/po-native-components';
import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';

// Mirrors Web/Session/Lifecycle design. Static targets, not native runtime evidence.
export const meta = { title: 'Native/Design/Session lifecycle', tags: ['style-system', 'mockup', 'native'] };
export default meta;
const STATES = [
  {
    id: 'opening',
    label: 'Opening',
    detail: 'Po is opening this session.',
    activity: 'Restoring the session before work resumes.',
  },
  {
    id: 'waiting',
    label: 'Waiting for profile',
    detail: 'Po is waiting for the saved profile.',
    activity: 'Work will resume after the profile and startup checks are ready.',
  },
  {
    id: 'ready',
    label: 'Ready',
    detail: 'Startup checks passed. You can continue.',
    activity: 'Startup checks passed.',
  },
  {
    id: 'stopping',
    label: 'Stopping',
    detail: 'Po is stopping this session.',
    activity: 'Waiting for the session to stop.',
  },
  {
    id: 'failed',
    label: 'Could not open',
    detail: 'A startup check failed. The conversation is still available.',
    activity: 'Startup stopped before work could resume.',
  },
  {
    id: 'paused',
    label: 'Recovery paused',
    detail: 'Automatic recovery paused after repeated failures.',
    activity: 'Po will not keep reopening this session automatically.',
  },
] as const;
type State = { id: (typeof STATES)[number]['id']; label: string; detail: string; activity: string };

function Status({ state }: { state: State }) {
  const progress = ['opening', 'waiting', 'stopping'].includes(state.id);
  return (
    <View style={styles.status}>
      <View style={[styles.dot, progress ? styles.progress : state.id === 'failed' ? styles.failureDot : null]} />
      <Text style={[styles.secondary, state.id === 'failed' ? styles.failure : null]}>{state.label}</Text>
    </View>
  );
}

function Session({ state }: { state: State }) {
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.title}>Review component stories</Text>
        <Status state={state} />
      </View>
      <View style={styles.body}>
        <Text style={styles.heading}>Activity</Text>
        <Text style={styles.secondary}>{state.activity}</Text>
        <View style={styles.history}>
          <Text style={styles.bodyText}>Review the component stories before release.</Text>
          <Text style={styles.secondary}>
            The recorded conversation stays available while the session changes state.
          </Text>
        </View>
        <View style={styles.space} />
        {state.id === 'ready' ? (
          <View style={styles.panel}>
            <Input accessibilityLabel="Message" placeholder="Message Po…" />
            <Button variant="primary" disabled>
              Send
            </Button>
          </View>
        ) : (
          <View style={styles.panel}>
            <Text style={[styles.heading, state.id === 'failed' ? styles.failure : null]}>{state.label}</Text>
            <Text style={styles.secondary}>{state.detail}</Text>
            {state.id === 'failed' ? <Button variant="primary">Retry opening</Button> : null}
            {state.id === 'paused' ? <Button variant="outline">Wake session</Button> : null}
          </View>
        )}
      </View>
    </View>
  );
}

function List({ scheme }: { scheme: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.rail}>
        <Text style={styles.title}>Sessions</Text>
        <Text style={styles.secondary}>po / Review component stories</Text>
        {STATES.map((state) => {
          const session = railSession({ id: state.id, name: 'Review component stories', status: state.label });
          return (
            <View key={state.id} style={styles.row}>
              <Text style={styles.heading}>{session.name}</Text>
              <Status state={state} />
              <Text style={styles.secondary}>{state.detail}</Text>
            </View>
          );
        })}
      </View>
    </PhoneFrame>
  );
}

function Sessions({ scheme }: { scheme: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme} width={1254} height={1728}>
      <View style={styles.filmstrip}>
        {STATES.map((state) => (
          <View key={state.id} style={styles.phone}>
            <Session state={state} />
          </View>
        ))}
      </View>
    </PhoneFrame>
  );
}
function Single({ state }: { state: State }) {
  return (
    <PhoneFrame scheme="light">
      <Session state={state} />
    </PhoneFrame>
  );
}
export const Playground = { render: () => <List scheme="light" /> };
export const ListLight = { render: () => <List scheme="light" /> };
export const ListDark = { render: () => <List scheme="dark" /> };
export const SessionsLight = { render: () => <Sessions scheme="light" /> };
export const SessionsDark = { render: () => <Sessions scheme="dark" /> };
export const Opening = { render: () => <Single state={STATES[0]} /> };
export const Waiting = { render: () => <Single state={STATES[1]} /> };
export const Ready = { render: () => <Single state={STATES[2]} /> };
export const Stopping = { render: () => <Single state={STATES[3]} /> };
export const Failed = { render: () => <Single state={STATES[4]} /> };
export const Paused = { render: () => <Single state={STATES[5]} /> };
export const WaitingProvider = {
  render: () => (
    <Single
      state={{
        ...STATES[1],
        label: 'Waiting for provider',
        detail: 'Po is waiting for the model provider to be ready.',
      }}
    />
  ),
};
export const WaitingPlugin = {
  render: () => (
    <Single
      state={{ ...STATES[1], label: 'Waiting for startup check', detail: 'Po is waiting for a plugin startup check.' }}
    />
  ),
};

const styles = StyleSheet.create((theme) => ({
  filmstrip: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(3), backgroundColor: theme.colors.rail },
  phone: { width: 402, height: 852 },
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  rail: { flex: 1, padding: theme.spacing(4), gap: theme.spacing(3), backgroundColor: theme.colors.rail },
  header: { padding: theme.spacing(4), gap: theme.spacing(2), borderBottomWidth: 1, borderColor: theme.colors.border },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: '600',
    fontSize: theme.fontSize.lg,
    color: theme.colors.hi,
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: '600',
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
  },
  bodyText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.lg, color: theme.colors.text },
  secondary: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  body: { flex: 1, padding: theme.spacing(4), paddingBottom: theme.spacing(10), gap: theme.spacing(3) },
  space: { flex: 1 },
  history: { gap: theme.spacing(4), paddingVertical: theme.spacing(6) },
  panel: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
    padding: theme.spacing(4),
    gap: theme.spacing(3),
  },
  row: {
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
    paddingVertical: theme.spacing(3),
    gap: theme.spacing(2),
  },
  status: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  dot: {
    width: theme.spacing(2),
    height: theme.spacing(2),
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.dim,
  },
  progress: { backgroundColor: theme.colors.green },
  failureDot: { backgroundColor: theme.colors.red },
  failure: { color: theme.colors.red },
}));
