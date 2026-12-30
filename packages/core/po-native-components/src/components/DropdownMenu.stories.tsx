/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. The menu is held `open`
 * because the renderer screenshots without interacting; natively it rises as
 * an action sheet. Submenus are not ported, so the web's export submenu is
 * absent. `Playground` is the story the style-system extension renders by
 * default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from './DropdownMenu';
import { PoNativeProvider } from './PoNativeProvider';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/DropdownMenu',
  component: DropdownMenu,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <View style={styles.section}>
          <SectionLabel>open menu · every item variant</SectionLabel>
          <DropdownMenu open>
            <DropdownMenuTrigger variant="outline" size="sm" style={styles.trigger}>
              session
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuLabel>session</DropdownMenuLabel>
              <DropdownMenuGroup>
                <DropdownMenuItem>
                  open
                  <DropdownMenuShortcut>⌘O</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem indented>indented row</DropdownMenuItem>
                <DropdownMenuItem disabled>disabled row</DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem checked>wrap lines</DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={false}>show timestamps</DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup value="sonnet">
                <DropdownMenuRadioItem value="sonnet">sonnet</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="opus">opus</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive">delete session</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </View>
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: {
    flex: 1,
    minHeight: 640,
    gap: theme.spacing(6),
    padding: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
  section: { gap: theme.spacing(2) },
  trigger: { alignSelf: 'flex-start' },
}));
