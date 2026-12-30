import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { ScrollView } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { type Scene, useReviewDraft } from './storyReviewSettings.fixture';
import { StorySettingsView } from './StorySettingsView.native';
function Target({ initial = 'Playground', light = false }: { initial?: Scene; light?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(light ? 'light' : 'dark');
  return (
    <PoNativeProvider>
      <Screen initial={initial} />
    </PoNativeProvider>
  );
}
function Screen({ initial }: { initial: Scene }) {
  const d = useReviewDraft(initial);
  return (
    <ScrollView style={{ width: 393, height: 852 }} contentContainerStyle={{ flexGrow: 1 }}>
      <StorySettingsView d={d} />
    </ScrollView>
  );
}
const meta = { title: 'Native/Settings/Reviews/Story', component: Target, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target initial="Playground" /> };
export const PlaygroundLight = { render: () => <Target initial="Playground" light /> };
export const Disabled = { render: () => <Target initial="Disabled" /> };
export const DisabledLight = { render: () => <Target initial="Disabled" light /> };
export const Enabled = { render: () => <Target initial="Enabled" /> };
export const EnabledLight = { render: () => <Target initial="Enabled" light /> };
export const Automatic = { render: () => <Target initial="Automatic" /> };
export const AutomaticLight = { render: () => <Target initial="Automatic" light /> };
export const TierSelected = { render: () => <Target initial="TierSelected" /> };
export const TierSelectedLight = { render: () => <Target initial="TierSelected" light /> };
export const PickerOpen = { render: () => <Target initial="PickerOpen" /> };
export const PickerOpenLight = { render: () => <Target initial="PickerOpen" light /> };
export const ResetInherited = { render: () => <Target initial="ResetInherited" /> };
export const ResetInheritedLight = { render: () => <Target initial="ResetInherited" light /> };
export const Checking = { render: () => <Target initial="Checking" /> };
export const CheckingLight = { render: () => <Target initial="Checking" light /> };
export const PreviewError = { render: () => <Target initial="PreviewError" /> };
export const PreviewErrorLight = { render: () => <Target initial="PreviewError" light /> };
export const Conflict = { render: () => <Target initial="Conflict" /> };
export const ConflictLight = { render: () => <Target initial="Conflict" light /> };
export const NeedsConfirmation = { render: () => <Target initial="NeedsConfirmation" /> };
export const NeedsConfirmationLight = { render: () => <Target initial="NeedsConfirmation" light /> };
export const Unsupported = { render: () => <Target initial="Unsupported" /> };
export const UnsupportedLight = { render: () => <Target initial="Unsupported" light /> };
export const Unavailable = { render: () => <Target initial="Unavailable" /> };
export const UnavailableLight = { render: () => <Target initial="Unavailable" light /> };
export const NoModels = { render: () => <Target initial="NoModels" /> };
export const NoModelsLight = { render: () => <Target initial="NoModels" light /> };
export const Loading = { render: () => <Target initial="Loading" /> };
export const LoadingLight = { render: () => <Target initial="Loading" light /> };
export const LoadError = { render: () => <Target initial="LoadError" /> };
export const LoadErrorLight = { render: () => <Target initial="LoadError" light /> };
export const Saving = { render: () => <Target initial="Saving" /> };
export const SavingLight = { render: () => <Target initial="Saving" light /> };
export const SaveError = { render: () => <Target initial="SaveError" /> };
export const SaveErrorLight = { render: () => <Target initial="SaveError" light /> };
export const ReadOnly = { render: () => <Target initial="ReadOnly" /> };
export const ReadOnlyLight = { render: () => <Target initial="ReadOnly" light /> };
export const ChooseComputer = { render: () => <Target initial="ChooseComputer" /> };
export const ChooseComputerLight = { render: () => <Target initial="ChooseComputer" light /> };
export const StepUp = { render: () => <Target initial="StepUp" /> };
export const StepUpLight = { render: () => <Target initial="StepUp" light /> };
export const Reconnect = { render: () => <Target initial="Reconnect" /> };
export const ReconnectLight = { render: () => <Target initial="Reconnect" light /> };
export const NoWorkspaces = { render: () => <Target initial="NoWorkspaces" /> };
export const NoWorkspacesLight = { render: () => <Target initial="NoWorkspaces" light /> };
