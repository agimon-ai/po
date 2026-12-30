import { Select, Sheet, SheetContent } from '@agimon-ai/po-native-components';
import { useState } from 'react';

import { type DesignScheme, PhoneFrame } from '../screens/designFrame';
import { CoordinatorNewProfileView, CoordinatorProfileSheetView } from './SessionSheets';

// Dark and ProfilePicker match the approved targets in tmp/design-evidence/native-create-bot-2026-11-16.
// Runtime code never imports this file.
export const meta = {
  title: 'Native/Design/Coordinator profile',
  component: Preview,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

const FILE_PROFILE_SOURCE = 'files';
function Preview({
  scheme = 'light',
  state = 'ready',
}: {
  scheme?: DesignScheme;
  state?: 'ready' | 'loading' | 'empty' | 'error' | 'saved' | 'coordinator' | 'coordinator-taken';
}) {
  const [profile, setProfile] = useState<string | undefined>(
    state === 'saved' ? 'calm-planner' : state === 'empty' || state === 'error' ? undefined : 'ponytail',
  );
  const [reloaded, setReloaded] = useState(false);
  const [actAsCoordinator, setActAsCoordinator] = useState(state === 'coordinator');
  const failed = (state === 'error' || state === 'saved') && !reloaded;
  const savedProfile = state === 'saved' ? { name: 'calm-planner', displayName: 'Calm planner' } : undefined;
  return (
    <PhoneFrame scheme={scheme}>
      <Sheet open>
        <SheetContent>
          <CoordinatorProfileSheetView
            loading={state === 'loading'}
            busy={false}
            profile={profile}
            onProfile={setProfile}
            actAsCoordinator={actAsCoordinator}
            onActAsCoordinator={setActAsCoordinator}
            {...(state === 'coordinator-taken' ? { coordinatorBlocked: 'Home already has a coordinator.' } : {})}
            catalog={
              failed
                ? undefined
                : {
                    readiness: 'ready',
                    profiles:
                      state === 'empty'
                        ? []
                        : savedProfile
                          ? [
                              ...PROFILES,
                              {
                                name: savedProfile.name,
                                identity: { name: savedProfile.displayName },
                                sourceId: FILE_PROFILE_SOURCE,
                              },
                            ]
                          : PROFILES,
                  }
            }
            catalogError={failed ? 'The request did not reach Po on your computer.' : undefined}
            savedProfile={savedProfile}
            error=""
            onReload={() => setReloaded(true)}
            onNewProfile={() => {}}
            onCreate={() => {}}
          />
        </SheetContent>
      </Sheet>
    </PhoneFrame>
  );
}

export const Playground = { render: () => <Preview /> };
export const Light = { render: () => <Preview /> };
export const Dark = { render: () => <Preview scheme="dark" /> };
export const Loading = { render: () => <Preview state="loading" /> };
export const Empty = { render: () => <Preview state="empty" /> };
export const Failure = { render: () => <Preview state="error" /> };
export const SavedProfileWhileUnavailable = { render: () => <Preview scheme="dark" state="saved" /> };
export const ActAsCoordinator = { render: () => <Preview state="coordinator" /> };
export const CoordinatorTaken = { render: () => <Preview state="coordinator-taken" /> };

const PROFILE_NAMES = [
  'Ponytail',
  'Po',
  'Designer',
  'Reviewer',
  'Researcher',
  'Writer',
  'Ops',
  'Tester',
  'Planner',
  'Translator',
  'Analyst',
];
const PROFILES = PROFILE_NAMES.map((name) => ({
  name: name.toLowerCase(),
  identity: { name },
  sourceId: FILE_PROFILE_SOURCE,
}));

function PickerPreview({ scheme = 'dark' }: { scheme?: DesignScheme }) {
  const [profile, setProfile] = useState('ponytail');
  return (
    <PhoneFrame scheme={scheme}>
      <Select
        title="Profile"
        searchPlaceholder="Search profiles"
        avatars
        defaultOpen
        onRefresh={() => {}}
        value={profile}
        onValueChange={setProfile}
        options={PROFILES.map((item) => ({ value: item.name, label: item.identity.name }))}
      />
    </PhoneFrame>
  );
}

export const ProfilePicker = { render: () => <PickerPreview /> };
export const ProfilePickerLight = { render: () => <PickerPreview scheme="light" /> };

function NewProfilePreview({ scheme = 'light' }: { scheme?: DesignScheme }) {
  const [value, setValue] = useState<Parameters<typeof CoordinatorNewProfileView>[0]['value']>({
    displayName: 'Calm planner',
    alias: 'calm-planner',
    preset: 'focused',
  });
  return (
    <PhoneFrame scheme={scheme}>
      <Sheet open>
        <SheetContent>
          <CoordinatorNewProfileView
            value={value}
            busy={false}
            error=""
            onChange={setValue}
            onBack={() => {}}
            onSave={() => {}}
          />
        </SheetContent>
      </Sheet>
    </PhoneFrame>
  );
}

export const NewProfile = { render: () => <NewProfilePreview /> };
export const NewProfileDark = { render: () => <NewProfilePreview scheme="dark" /> };
