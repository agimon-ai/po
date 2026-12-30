/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * List is native only (the web uses card buttons), so its sections are its
 * own. Each list sits in a fixed-height frame, because a virtualised list
 * needs bounds. `Playground` is the story the style-system extension renders
 * by default.
 */
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Badge } from './Badge';
import { Button } from './Button';
import { Dot } from './Dot';
import { EmptyState } from './EmptyState';
import { List, ListRow } from './List';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/List',
  component: List,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

interface Session {
  id: string;
  title: string;
  detail: string;
  live: boolean;
}

const SESSIONS: Session[] = [
  { id: 's1', title: 'Fix the flaky sync test', detail: 'po-core · 2 min ago', live: true },
  { id: 's2', title: 'Native component library', detail: 'po-native-components · 1 h ago', live: false },
  { id: 's3', title: 'Release notes for alpha', detail: 'docs · yesterday', live: false },
];

const MESSAGES = Array.from({ length: 12 }, (_, index) => ({ id: `m${index}`, text: `Message ${index + 1}` }));

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>rows with disclosure</SectionLabel>
        <View style={styles.box}>
          <List
            data={SESSIONS}
            keyExtractor={(session) => session.id}
            renderItem={(session, index) => (
              <ListRow
                title={session.title}
                description={session.detail}
                leading={<Dot tone={session.live ? 'green' : 'muted'} pulse={session.live} />}
                trailing={session.live ? <Badge tone="green">live</Badge> : null}
                selected={index === 0}
                disclosure
                onPress={() => undefined}
              />
            )}
          />
        </View>
      </View>

      <View style={styles.section}>
        <SectionLabel>static rows with an action</SectionLabel>
        <View style={styles.box}>
          <List
            data={SESSIONS.slice(1)}
            keyExtractor={(session) => session.id}
            renderItem={(session) => (
              <ListRow
                title={session.title}
                description={session.detail}
                trailing={
                  <Button variant="ghost" size="sm">
                    Revoke
                  </Button>
                }
              />
            )}
          />
        </View>
      </View>

      <View style={styles.section}>
        <SectionLabel>start at bottom</SectionLabel>
        <View style={styles.box}>
          <List
            data={MESSAGES}
            keyExtractor={(message) => message.id}
            startAtBottom
            separators={false}
            contentPadding={8}
            renderItem={(message) => <Text style={styles.message}>{message.text}</Text>}
          />
        </View>
      </View>

      <View style={styles.section}>
        <SectionLabel>empty</SectionLabel>
        <View style={styles.box}>
          <List
            data={[] as Session[]}
            keyExtractor={(session) => session.id}
            renderItem={(session) => <ListRow title={session.title} />}
            empty={<EmptyState title="No sessions yet. Start one in Po on your computer." />}
          />
        </View>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  box: {
    height: 168,
    overflow: 'hidden',
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  message: {
    paddingVertical: theme.spacing(1),
    color: theme.colors.text,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
}));
