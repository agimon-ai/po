/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word, though `side` and
 * `width` are dropped natively: both sheets rise from the bottom edge and the
 * second stacks over the first. `Playground` is the story the style-system
 * extension renders by default.
 */
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { Button } from './Button';
import { PoNativeProvider } from './PoNativeProvider';
import { SectionLabel } from './SectionLabel';
import {
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from './Sheet';

const meta = {
  title: 'Native/Components/Sheet',
  component: Sheet,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <SectionLabel>sheets render over this surface</SectionLabel>

        <Sheet open>
          <SheetContent>
            <SheetHeader dismissible={false}>
              <SheetTitle>filters</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SectionLabel>side left / width sm / header plain</SectionLabel>
              <SheetDescription>
                The close control turned off, for a sheet whose header already owns its right edge.
              </SheetDescription>
            </SheetBody>
          </SheetContent>
        </Sheet>

        <Sheet open>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>run detail</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SectionLabel>side right / width lg / header dismissible</SectionLabel>
              <SheetDescription>The default close control. Drag down or tap the backdrop to close.</SheetDescription>
            </SheetBody>
            <SheetFooter>
              <Text style={styles.hint}>drag down to close</Text>
              <Button variant="primary" size="sm">
                rerun
              </Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  ),
};

function PinnedTarget({ scheme }: { scheme: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>
        <Sheet open>
          <SheetContent
            footer={
              <SheetFooter>
                <SheetClose accessibilityLabel="Cancel pinned sheet">Cancel</SheetClose>
                <Button variant="primary" accessibilityLabel="Approve pinned sheet">
                  Approve
                </Button>
              </SheetFooter>
            }
          >
            <SheetHeader>
              <SheetTitle>Pinned actions</SheetTitle>
            </SheetHeader>
            <SheetBody>
              {Array.from({ length: 64 }, (_, index) => (
                <SheetDescription key={index}>
                  Detail {String(index + 1)} remains in the scrolling body.
                </SheetDescription>
              ))}
              <SheetDescription>Last detail stays reachable above the footer.</SheetDescription>
            </SheetBody>
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  );
}
export const PinnedFooter = { render: () => <PinnedTarget scheme="light" /> };
export const PinnedFooterDark = { render: () => <PinnedTarget scheme="dark" /> };

const styles = StyleSheet.create((theme) => ({
  frame: {
    flex: 1,
    minHeight: 640,
    gap: theme.spacing(6),
    padding: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
  hint: { color: theme.colors.faint, fontSize: theme.fontSize['2xs'], lineHeight: theme.lineHeight['2xs'] },
}));
