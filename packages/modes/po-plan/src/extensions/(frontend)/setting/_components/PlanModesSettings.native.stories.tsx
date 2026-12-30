/*
 * Settings > Plan modes on the phone. Host modes only; fixtures are fixed so
 * every render is the same.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type { PlanModeDraft, PlanModeDraftErrors, PlanModeEntry } from '../../../../types/planModes';
import { PlanModesNativeView, type PlanModesNativeDialog } from './PlanModesView.native';

const codeReview: PlanModeEntry = {
  id: 'code-review',
  label: 'Code Review',
  description: 'Review a change and plan the fixes.',
  brief: 'Review the change the person names...',
  scope: 'host',
  overridesHost: false,
};
const architecture: PlanModeEntry = {
  id: 'architecture',
  label: 'Architecture',
  description: 'Compare two designs before choosing one.',
  brief: 'Compare at least two designs...',
  scope: 'host',
  overridesHost: false,
};
const filled: PlanModeDraft = {
  id: 'code-review',
  label: 'Code Review',
  description: 'Review a change and plan the fixes.',
  brief:
    'Review the change, commit range or files the person names. Focus on concrete bugs, regressions, security risks and missing tests, not style.',
};
const empty: PlanModeDraft = { id: '', label: '', description: '', brief: '' };

interface TargetProps {
  scheme?: 'light' | 'dark';
  modes?: readonly PlanModeEntry[] | 'loading';
  loadFailed?: boolean;
  dialog?: PlanModesNativeDialog;
  draft?: PlanModeDraft;
  errors?: PlanModeDraftErrors;
  conflict?: boolean;
  openMenu?: string;
}

function Target({
  scheme = 'dark',
  modes = [codeReview, architecture],
  loadFailed,
  dialog: initialDialog,
  draft: initialDraft = empty,
  errors,
  conflict,
  openMenu,
}: TargetProps) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [dialog, setDialog] = useState(initialDialog);
  const [draft, setDraft] = useState(initialDraft);
  return (
    <PoNativeProvider>
      <ScrollView style={{ width: 393, height: 852 }} contentContainerStyle={{ padding: 16 }}>
        <PlanModesNativeView
          modes={modes === 'loading' ? undefined : modes}
          loadFailed={loadFailed}
          dialog={dialog}
          draft={draft}
          errors={errors}
          conflict={conflict}
          openMenu={openMenu}
          onAdd={() => setDialog({ kind: 'add' })}
          onEdit={(mode) => setDialog({ kind: 'edit', mode })}
          onRemove={(mode) => setDialog({ kind: 'remove', mode })}
          onDraftChange={setDraft}
          onSubmit={() => setDialog(undefined)}
          onCancel={() => setDialog(undefined)}
          onReload={() => undefined}
          onRetry={() => undefined}
        />
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Plan/Settings/PlanModes',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Empty = { render: () => <Target modes={[]} /> };
export const Loading = { render: () => <Target modes="loading" /> };
export const LoadFailed = { render: () => <Target loadFailed /> };
export const MenuOpen = { render: () => <Target openMenu="code-review" /> };
export const New = { render: () => <Target dialog={{ kind: 'add' }} draft={filled} /> };
export const ValidationError = {
  render: () => (
    <Target
      dialog={{ kind: 'add' }}
      draft={{ ...filled, id: 'normal' }}
      errors={{ id: 'normal is built in. Pick another id, such as normal-strict.' }}
    />
  ),
};
export const Conflict = {
  render: () => <Target dialog={{ kind: 'edit', mode: codeReview }} draft={filled} conflict />,
};
export const ConfirmRemove = { render: () => <Target dialog={{ kind: 'remove', mode: codeReview }} /> };
