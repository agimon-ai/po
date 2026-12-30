import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import { type Scene, useReviewDraft } from './storyReviewSettings.fixture';
import { StorySettingsView } from './StorySettingsView';
function Target({ initial = 'Playground', dark = false }: { initial?: Scene; dark?: boolean }) {
  const d = useReviewDraft(initial);
  return (
    <main
      style={
        {
          ...themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!),
          colorScheme: dark ? 'dark' : 'light',
        } as CSSProperties
      }
      className="min-h-screen w-screen bg-po-bg p-4 text-base text-po-text sm:p-8"
    >
      <StorySettingsView d={d} />
    </main>
  );
}
const meta = { title: 'Settings/Reviews/Story', component: Target, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <Target initial="Playground" /> };
export const Disabled = { render: () => <Target initial="Disabled" /> };
export const Enabled = { render: () => <Target initial="Enabled" /> };
export const Automatic = { render: () => <Target initial="Automatic" /> };
export const TierSelected = { render: () => <Target initial="TierSelected" /> };
export const PickerOpen = { render: () => <Target initial="PickerOpen" /> };
export const ResetInherited = { render: () => <Target initial="ResetInherited" /> };
export const Checking = { render: () => <Target initial="Checking" /> };
export const PreviewError = { render: () => <Target initial="PreviewError" /> };
export const Conflict = { render: () => <Target initial="Conflict" /> };
export const NeedsConfirmation = { render: () => <Target initial="NeedsConfirmation" /> };
export const Unsupported = { render: () => <Target initial="Unsupported" /> };
export const Unavailable = { render: () => <Target initial="Unavailable" /> };
export const NoModels = { render: () => <Target initial="NoModels" /> };
export const Loading = { render: () => <Target initial="Loading" /> };
export const LoadError = { render: () => <Target initial="LoadError" /> };
export const Saving = { render: () => <Target initial="Saving" /> };
export const SaveError = { render: () => <Target initial="SaveError" /> };
export const ReadOnly = { render: () => <Target initial="ReadOnly" /> };
export const PlaygroundDark = { render: () => <Target initial="Playground" dark /> };
export const DisabledDark = { render: () => <Target initial="Disabled" dark /> };
export const EnabledDark = { render: () => <Target initial="Enabled" dark /> };
export const AutomaticDark = { render: () => <Target initial="Automatic" dark /> };
export const TierSelectedDark = { render: () => <Target initial="TierSelected" dark /> };
export const PickerOpenDark = { render: () => <Target initial="PickerOpen" dark /> };
export const ResetInheritedDark = { render: () => <Target initial="ResetInherited" dark /> };
export const CheckingDark = { render: () => <Target initial="Checking" dark /> };
export const PreviewErrorDark = { render: () => <Target initial="PreviewError" dark /> };
export const ConflictDark = { render: () => <Target initial="Conflict" dark /> };
export const NeedsConfirmationDark = { render: () => <Target initial="NeedsConfirmation" dark /> };
export const UnsupportedDark = { render: () => <Target initial="Unsupported" dark /> };
export const UnavailableDark = { render: () => <Target initial="Unavailable" dark /> };
export const NoModelsDark = { render: () => <Target initial="NoModels" dark /> };
export const LoadingDark = { render: () => <Target initial="Loading" dark /> };
export const LoadErrorDark = { render: () => <Target initial="LoadError" dark /> };
export const SavingDark = { render: () => <Target initial="Saving" dark /> };
export const SaveErrorDark = { render: () => <Target initial="SaveError" dark /> };
export const ReadOnlyDark = { render: () => <Target initial="ReadOnly" dark /> };
