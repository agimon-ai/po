import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AgentAvatar } from './AgentAvatar';

const meta = {
  title: 'Native/Components/AgentAvatar',
  component: AgentAvatar,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const SAMPLE_AVATAR =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const PEOPLE = [
  { name: 'Faris', seed: 'faris-c-6', state: 'running', image: SAMPLE_AVATAR },
  { name: 'Gita', seed: 'gita-a-7', state: 'waiting', image: undefined },
  { name: 'Hugo', seed: 'hugo-b-8', state: 'done', image: SAMPLE_AVATAR },
  { name: 'Ines', seed: 'ines-d-2', state: 'failed', image: undefined },
  { name: 'po-developer', seed: 'po-developer', state: undefined, image: undefined },
] as const;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      {(['md', 'sm'] as const).map((size) => (
        <View key={size} style={styles.row}>
          {PEOPLE.map((person) => (
            <AgentAvatar
              key={person.seed}
              name={person.name}
              seed={person.seed}
              image={person.image}
              state={person.state}
              size={size}
            />
          ))}
        </View>
      ))}
    </View>
  ),
};

/** Normal, assistant, coordinator and dormant faces at every size. */
export const AssistantKinds = {
  render: () => (
    <View style={styles.frame}>
      {(['sm', 'md', 'lg', 'xl'] as const).map((size) => (
        <View key={size} style={styles.row}>
          <AgentAvatar name="Faris" seed="faris-c-6" size={size} />
          <AgentAvatar name="po-developer" size={size} assistant state="running" />
          <AgentAvatar name="Home" size={size} coordinator />
          <AgentAvatar name="po-reviewer" size={size} assistant dormant />
        </View>
      ))}
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(4) },
}));
