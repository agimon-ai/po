import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { ScrollView, useWindowDimensions } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import {
  longReview,
  pendingScript,
  permanentScript,
  replacementReview,
  scriptsFixture,
} from './profileScripts.fixtures';
import { ProfileScripts } from './ProfileScripts.native';
import type { ProfileScriptReview, ProfileScriptsProps } from './profileScriptsTypes';

const meta = { title: 'Native/Profile/Scripts', component: ProfileScripts, tags: ['style-system', 'mockup', 'native'] };
export default meta;

function Frame({ children, dark = false }: { children: ReactNode; dark?: boolean }) {
  const { width, height } = useWindowDimensions();
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <ScrollView style={{ width, height }} contentContainerStyle={styles.screen}>
        {children}
      </ScrollView>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: { flexGrow: 1, padding: theme.spacing(4), backgroundColor: theme.colors.bg },
}));

function Story({
  dark,
  initialReview,
  ...props
}: ProfileScriptsProps & { dark?: boolean; initialReview?: ProfileScriptReview }) {
  const [review, setReview] = useState(initialReview);
  // Actions deliberately stay unwired. This is a review target, not a simulated successful write.
  return (
    <Frame dark={dark}>
      <ProfileScripts
        scripts={scriptsFixture}
        review={review}
        onClose={() => setReview(undefined)}
        onOpen={(script) =>
          setReview(
            script.name === pendingScript.name
              ? script.session
                ? replacementReview
                : { source: permanentScript }
              : { source: { ...script, code: 'export default function run() {\n  return [];\n}' } },
          )
        }
        onAction={() => undefined}
        onRefresh={() => undefined}
        {...props}
      />
    </Frame>
  );
}

export const Playground = { render: () => <Story /> };
export const Replacement = { render: () => <Story initialReview={replacementReview} /> };
export const ReplacementDark = { render: () => <Story initialReview={replacementReview} dark /> };
export const Pending = {
  render: () => <Story initialReview={{ source: { ...pendingScript, name: 'deduplicate-notes' } }} />,
};
export const Permanent = { render: () => <Story initialReview={{ source: permanentScript }} /> };
export const Loading = { render: () => <Story loading scripts={undefined} /> };
export const Empty = { render: () => <Story scripts={{ permanent: [], pending: [] }} /> };
export const Error = { render: () => <Story error scripts={undefined} /> };
export const Conflict = { render: () => <Story initialReview={replacementReview} conflict /> };
export const LongCode = { render: () => <Story initialReview={longReview} /> };
export const ActionInProgress = { render: () => <Story initialReview={replacementReview} busy="promote" /> };
export const SourceLoading = { render: () => <Story sourceLoading /> };
export const SourceError = { render: () => <Story sourceError onRetrySource={() => undefined} /> };
export const ActionError = { render: () => <Story initialReview={replacementReview} actionError /> };
