/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. Every root is `open`, so
 * all three widths paint at once; two cards take a `top`/`bottom` override to
 * claim their own slot, as on the web. `Playground` is the story the
 * style-system extension renders by default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Button } from './Button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './Dialog';
import { PoNativeProvider } from './PoNativeProvider';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/Dialog',
  component: Dialog,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <SectionLabel>dialog renders over this surface</SectionLabel>

        <Dialog open>
          <DialogContent width="sm" style={styles.top}>
            <DialogHeader>
              <DialogTitle>discard draft</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <SectionLabel>width sm / footer plain</SectionLabel>
              <DialogDescription>The narrow preset: one question, two answers, nothing to read.</DialogDescription>
              <DialogFooter>
                <Button variant="ghost" size="sm">
                  cancel
                </Button>
                <Button variant="danger" size="sm">
                  discard
                </Button>
              </DialogFooter>
            </DialogBody>
          </DialogContent>
        </Dialog>

        <Dialog open>
          <DialogContent width="md">
            <DialogHeader dismissible>
              <DialogTitle>rename session</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <SectionLabel>width md / header dismissible</SectionLabel>
              <DialogDescription>
                The default preset, with the close control the header hides unless `dismissible` is set.
              </DialogDescription>
            </DialogBody>
            <DialogFooter variant="bar">
              {'back to close'}
              <Button variant="primary" size="sm">
                save
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open>
          <DialogContent width="lg" style={styles.bottom}>
            <DialogHeader>
              <DialogTitle>run configuration</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <SectionLabel>width lg / footer bar</SectionLabel>
              <DialogDescription>
                The wide preset, for a body that holds a form or a diff rather than a sentence.
              </DialogDescription>
            </DialogBody>
            <DialogFooter variant="bar">
              {'changes apply to new runs'}
              <View style={styles.actions}>
                <Button variant="ghost" size="sm">
                  cancel
                </Button>
                <Button variant="primary" size="sm">
                  apply
                </Button>
              </View>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: {
    flex: 1,
    minHeight: 800,
    gap: theme.spacing(6),
    padding: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
  // Pinned between 12pt side insets, the same edge clearance the centred card keeps.
  top: { position: 'absolute', top: theme.spacing(6), left: theme.spacing(3), right: theme.spacing(3), width: 'auto' },
  bottom: {
    position: 'absolute',
    bottom: theme.spacing(6),
    left: theme.spacing(3),
    right: theme.spacing(3),
    width: 'auto',
  },
  actions: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
}));
