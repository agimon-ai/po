/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The runtime view behind the phone's Prompts tab, checked against the approved
 * Prompt/Design/PromptsSheet (native) stories. The host puts it under the
 * Activity sheet's tab strip, which lives in po-native, so the frame here is a
 * bare sheet.
 */
import { PoNativeProvider, Sheet, SheetContent } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { SavedPromptView } from '../../../../../../types/webPrompts';
import { draftOf, EMPTY_DRAFT } from '../../_lib/promptsActions';
import { PromptsInsertView, type PromptsInsertViewProps } from './PromptsInsertPanel.native';

const prompts: readonly SavedPromptView[] = [
  {
    name: 'ship-it',
    description: 'Run the affected targets, then report what changed',
    text: 'Run the affected Nx lint, typecheck, build and test targets, then report what changed.',
  },
  {
    name: 'review-diff',
    description: 'Review the working tree for concrete defects',
    text: 'Review the working tree for defects, regressions and missing tests. Name files and lines.',
  },
  {
    name: 'explain-this-flow',
    description: 'Trace one flow end to end before touching it',
    text: 'Trace this flow from entry point to persistence and list every side effect on the way.',
  },
];

function Panel({ scheme = 'dark', ...props }: Partial<PromptsInsertViewProps> & { scheme?: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Sheet open>
          <SheetContent>
            <PromptsInsertView
              prompts={prompts}
              loading={false}
              loadError=""
              sessionId="session-1"
              onReload={() => Promise.resolve()}
              onPick={() => undefined}
              {...props}
            />
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Prompt/PromptsInsertPanel (native)',
  tags: ['style-system', 'native'],
};

export default meta;

export const Playground = { render: () => <Panel /> };
export const PlaygroundLight = { render: () => <Panel scheme="light" /> };
export const Editing = { render: () => <Panel initialDraft={draftOf(prompts[0])} /> };
export const EditingLight = { render: () => <Panel scheme="light" initialDraft={draftOf(prompts[0])} /> };
export const NewPrompt = { render: () => <Panel initialDraft={EMPTY_DRAFT} /> };
export const Empty = { render: () => <Panel prompts={[]} /> };
export const LoadError = { render: () => <Panel prompts={[]} loadError="The hub did not answer." /> };
export const Loading = { render: () => <Panel prompts={[]} loading /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, minHeight: 852, backgroundColor: theme.colors.bg },
}));

const largeLibrary = Array.from({ length: 80 }, (_, index) => ({
  name: `prompt-${index + 1}`,
  description: `Reusable prompt ${index + 1}`,
  text: `Full text for reusable prompt ${index + 1}. https://example.com/prompts/${index + 1}`,
}));
export const LargeLibrary = { tags: ['mockup'], render: () => <Panel prompts={largeLibrary} /> };
export const LargeLibraryLight = { tags: ['mockup'], render: () => <Panel scheme="light" prompts={largeLibrary} /> };
