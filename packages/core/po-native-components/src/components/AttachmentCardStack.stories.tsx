/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`. Image stacks hold one 168px frame and text
 * stacks one 96px frame in every state, so a review compares heights directly.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type AttachmentCard, AttachmentCardStack } from './AttachmentCardStack';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/AttachmentCardStack',
  component: AttachmentCardStack,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const noop = () => undefined;
const THUMB = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#2e3440"/><g fill="#d8dee9"><rect x="24" y="330" width="300" height="14" rx="7"/><rect x="24" y="360" width="340" height="14" rx="7"/><rect x="24" y="390" width="220" height="14" rx="7"/></g><rect x="24" y="440" width="342" height="90" rx="16" fill="#4c566a"/></svg>',
)}`;

const READY: AttachmentCard[] = [
  {
    id: 'a',
    kind: 'image',
    title: 'login-screen.png',
    subtitle: '1170 x 2532 · 412 KB',
    thumbnailUrl: THUMB,
    status: 'ready',
    onOpen: noop,
  },
  { id: 'b', kind: 'file', title: 'auth-flow.md', subtitle: 'Markdown · 3 KB', status: 'ready', onOpen: noop },
  { id: 'c', kind: 'context', title: 'Author notes', subtitle: '4 annotations', status: 'ready', onOpen: noop },
];

const STATES: { label: string; cards: AttachmentCard[] }[] = [
  { label: 'ready, three cards', cards: READY },
  { label: 'image and context', cards: [READY[0]!, READY[2]!] },
  { label: 'text only, two cards', cards: [READY[1]!, READY[2]!] },
  { label: 'single image', cards: [READY[0]!] },
  { label: 'single file', cards: [READY[1]!] },
  { label: 'loading', cards: [{ id: 'l', kind: 'image', title: 'upload.png', status: 'loading' }] },
  {
    label: 'image error with retry',
    cards: [{ id: 'i', kind: 'image', title: 'upload.png', status: 'error', onRetry: noop }],
  },
  {
    label: 'error with retry',
    cards: [{ id: 'e', kind: 'file', title: 'report.pdf', status: 'error', onRetry: noop }],
  },
  { label: 'Expired (404)', cards: [{ id: 'x', kind: 'image', title: 'old-screenshot.png', status: 'expired' }] },
];

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <AttachmentCardStack cards={READY} />
    </View>
  ),
};

export const LastCard = {
  render: () => (
    <View style={styles.frame}>
      <AttachmentCardStack cards={READY} index={2} />
    </View>
  ),
};

export const States = {
  render: () => (
    <View style={styles.frame}>
      {STATES.map((state) => (
        <View key={state.label} style={styles.section}>
          <SectionLabel>{state.label}</SectionLabel>
          <AttachmentCardStack cards={state.cards} />
        </View>
      ))}
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { width: 360, padding: theme.spacing(4), gap: theme.spacing(4), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
}));
