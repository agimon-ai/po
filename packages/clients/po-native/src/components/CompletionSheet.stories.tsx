import { defineWebPlugin, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, PoNativeProvider, SheetBody, SheetDescription } from '@agimon-ai/po-native-components';
import {
  SessionScreen,
  CompletionSheet,
  type CompletionSource,
  nativeSlotProps,
  type TimelineEntry,
} from '@agimon-ai/po-native-dashboard';
import { type CompletionKind, HOST_SLOTS, installWebPlugins, resetWebPlugins } from '@agimon-ai/po-web-dashboard/core';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

const noop = () => {};
const ENTRIES: TimelineEntry[] = [
  { id: 'e1', role: 'user', text: 'Which agent should run the review?' },
  { id: 'e2', role: 'assistant', text: 'Available: po-developer, po-reviewer, po-tester. Want me to run one now?' },
];
const FILES = ['src/components/Composer.tsx', 'src/components/CompletionSheet.tsx', 'src/config/parser.ts'];
const SOURCE: CompletionSource = {
  commands: [
    { name: 'compact', description: 'Summarise the conversation so far to free up context' },
    { name: 'model', description: 'Switch the model for this session' },
    { name: 'new', description: 'Start a fresh session' },
    { name: 'skill:po-development', description: 'Implement scoped code changes and verify them' },
    { name: 'skill:design-workflow', description: 'Design or review a UI with rendered evidence' },
    { name: 'skill:po-telemetry', description: 'Query captured agent telemetry' },
    { name: 'skill:scaffolding', description: 'Create files from project templates' },
  ],
  searchFiles: (query) => Promise.resolve(FILES.filter((file) => file.includes(query))),
};

/** Stands in for a plugin's page, such as po-prompt's saved prompts. */
function StoryPage({ appendComposerDraft }: WebPluginSlotProps) {
  return (
    <SheetBody>
      <SheetDescription>A plugin draws its page here</SheetDescription>
      <Button variant="outline" onPress={() => appendComposerDraft('Run the affected targets.')}>
        Insert sample text
      </Button>
    </SheetBody>
  );
}

const STORY_PLUGIN = defineWebPlugin({
  id: 'story-prompts',
  fills: [
    {
      slot: HOST_SLOTS.composerMenu,
      id: 'prompts',
      data: { title: 'Prompts', hint: 'Add one of your saved prompts' },
      component: StoryPage,
    },
  ],
});

const meta = {
  title: 'Native/Components/Completion',
  component: CompletionSheet,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

function Session({
  scheme,
  draft,
  sheet,
}: {
  scheme: 'light' | 'dark';
  draft?: string;
  sheet?: { kind?: CompletionKind; query?: string; page?: string; plugins?: boolean };
}) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  resetWebPlugins();
  if (sheet?.plugins) installWebPlugins([STORY_PLUGIN]);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <SessionScreen
          sessionId="s1"
          entries={ENTRIES}
          onSend={noop}
          composer={{
            preset: 'copilot',
            completion: SOURCE,
            ...(draft ? { initialText: draft } : {}),
          }}
        />
        {sheet ? (
          <CompletionSheet
            open
            onOpenChange={noop}
            source={SOURCE}
            onPick={noop}
            slotProps={nativeSlotProps('s1', {}, noop)}
            {...(sheet.kind ? { defaultKind: sheet.kind } : {})}
            {...(sheet.query ? { defaultQuery: sheet.query } : {})}
            {...(sheet.page ? { defaultPage: sheet.page } : {})}
          />
        ) : null}
      </View>
    </PoNativeProvider>
  );
}

export const Playground = { render: () => <Session scheme="dark" /> };
export const InlineLight = { render: () => <Session scheme="light" draft="$po" /> };
export const InlineDark = { render: () => <Session scheme="dark" draft="$po" /> };
export const MenuLight = { render: () => <Session scheme="light" sheet={{}} /> };
export const MenuDark = { render: () => <Session scheme="dark" sheet={{}} /> };
export const SkillsLight = { render: () => <Session scheme="light" sheet={{ kind: 'skill' }} /> };
export const SkillsDark = { render: () => <Session scheme="dark" sheet={{ kind: 'skill' }} /> };
export const FilesLight = { render: () => <Session scheme="light" sheet={{ kind: 'file', query: 'src/comp' }} /> };
export const PluginMenuLight = { render: () => <Session scheme="light" sheet={{ plugins: true }} /> };
export const PluginPageLight = {
  render: () => <Session scheme="light" sheet={{ plugins: true, page: 'story-prompts:prompts' }} />,
};
export const PromptInsertedLight = {
  render: () => (
    <Session
      scheme="light"
      draft="Run the affected Nx lint, typecheck, build and test targets, then report what changed."
    />
  ),
};
