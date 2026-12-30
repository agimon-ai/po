/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * Design target for the phone's prompt library: the web dialog's "quiet list"
 * as a bottom sheet, with the same rows, copy and actions. Presentation only;
 * the phone has no prompt surface yet. One sheet per story, because each sheet
 * covers the whole screen.
 */
import {
  Button,
  fontOf,
  Input,
  Label,
  ListRow,
  PoNativeProvider,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Textarea,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { SavedPromptView } from '../../../../../../types/webPrompts';

type Scheme = 'dark' | 'light';

const PROMPT_LINES = 6;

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

function Frame({ scheme, title, children }: { scheme: Scheme; title: string; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Sheet open>
          <SheetContent>
            <SheetHeader closeLabel="Close prompts">
              <SheetTitle>{title}</SheetTitle>
            </SheetHeader>
            {children}
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  );
}

function Library({
  scheme = 'dark',
  items = prompts,
  state = 'ready',
}: {
  scheme?: Scheme;
  items?: readonly SavedPromptView[];
  state?: 'ready' | 'error';
}) {
  return (
    <Frame scheme={scheme} title="Prompts">
      <SheetBody>
        <SheetDescription>Choose a prompt to send it now</SheetDescription>
        <Input accessibilityLabel="Filter prompts" placeholder="Filter prompts" />
        {state === 'error' ? (
          <View style={styles.error}>
            <Text style={styles.errorText}>Your prompts could not be loaded. The hub did not answer.</Text>
            <Button variant="outline" size="sm">
              Retry
            </Button>
          </View>
        ) : items.length === 0 ? (
          <Text style={styles.empty}>No saved prompts yet. New prompt saves one for later.</Text>
        ) : (
          <View style={styles.rows}>
            {items.map((prompt, index) => (
              <View key={prompt.name}>
                {index > 0 ? <View style={styles.separator} /> : null}
                <ListRow
                  accessibilityLabel={`Send /${prompt.name}`}
                  onPress={() => undefined}
                  disclosure={false}
                  style={styles.row}
                  title={
                    <Text numberOfLines={1} style={styles.name}>
                      /{prompt.name}
                    </Text>
                  }
                  description={
                    <Text numberOfLines={1} style={styles.description}>
                      {prompt.description}
                    </Text>
                  }
                  trailing={
                    <View style={styles.rowActions}>
                      <Button variant="ghost" size="sm" accessibilityLabel={`Edit /${prompt.name}`}>
                        Edit
                      </Button>
                      <Button variant="ghost" size="sm" accessibilityLabel={`Remove /${prompt.name}`}>
                        Remove
                      </Button>
                    </View>
                  }
                />
              </View>
            ))}
          </View>
        )}
      </SheetBody>
      <SheetFooter style={styles.footer}>
        <Text style={styles.count}>{items.length === 0 ? 'Build your reusable library' : `${items.length} saved`}</Text>
        <Button variant="outline" size="sm">
          New prompt
        </Button>
      </SheetFooter>
    </Frame>
  );
}

function Editor({ scheme = 'dark', editing }: { scheme?: Scheme; editing: boolean }) {
  const draft = editing ? prompts[0] : undefined;
  return (
    <Frame scheme={scheme} title={editing ? 'Edit prompt' : 'New prompt'}>
      <SheetBody>
        <SheetDescription>
          {editing ? 'Make this prompt work your way' : 'Save a message you send often'}
        </SheetDescription>
        <View style={styles.field}>
          <Label>Prompt name</Label>
          <Input
            accessibilityLabel="Prompt name"
            autoCapitalize="none"
            value={draft?.name}
            placeholder="Lowercase letters, digits and dashes"
          />
        </View>
        <View style={styles.field}>
          <Label>Prompt text</Label>
          <Textarea
            accessibilityLabel="Prompt text"
            numberOfLines={PROMPT_LINES}
            value={draft?.text}
            placeholder="What Po should do when you send it"
          />
        </View>
        <View style={styles.actions}>
          <Button variant="outline">Cancel</Button>
          <Button variant="primary" disabled={!editing}>
            {editing ? 'Save changes' : 'Save prompt'}
          </Button>
        </View>
      </SheetBody>
    </Frame>
  );
}

const meta = {
  title: 'Prompt/Design/PromptsSheet (native)',
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = { render: () => <Library /> };
export const PlaygroundLight = { render: () => <Library scheme="light" /> };
export const Editing = { render: () => <Editor editing /> };
export const EditingLight = { render: () => <Editor scheme="light" editing /> };
export const NewPrompt = { render: () => <Editor editing={false} /> };
export const Empty = { render: () => <Library items={[]} /> };
export const LoadError = { render: () => <Library items={[]} state="error" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, minHeight: 852, backgroundColor: theme.colors.bg },
  footer: { paddingVertical: theme.spacing(4) },
  rows: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
  },
  row: { paddingHorizontal: theme.spacing(1) },
  separator: { height: StyleSheet.hairlineWidth, backgroundColor: theme.colors['border-soft'] },
  rowActions: { flexDirection: 'row', gap: theme.spacing(1) },
  name: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  description: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  empty: {
    paddingVertical: theme.spacing(6),
    textAlign: 'center',
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  error: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors['edge-red'],
  },
  errorText: {
    flex: 1,
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  count: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  field: { gap: theme.spacing(1.5) },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
}));
