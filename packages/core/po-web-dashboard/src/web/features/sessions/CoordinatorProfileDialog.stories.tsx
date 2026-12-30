import { applyTheme, builtinTheme, THEME_ATTRIBUTE } from '@agimon-ai/po-theme';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
import { type ComponentProps, type ReactNode, useEffect, useState } from 'react';

import type { CreateProfileInput } from '../../lib/hubApi';
import { CoordinatorProfileDialog } from './CoordinatorProfileDialog';

export const meta = {
  title: 'Web/Sessions/CoordinatorProfileDialog',
  component: CoordinatorProfileDialog,
  tags: ['style-system', 'mockup'],
};
export default meta;

const FILE_PROFILE_SOURCE = 'files';
const WORK_PROFILE = 'work';
const PROFILES = [
  { name: WORK_PROFILE, identity: { name: 'Work' }, sourceId: FILE_PROFILE_SOURCE },
  { name: 'personal', identity: { name: 'Personal' }, sourceId: FILE_PROFILE_SOURCE },
];

function Target({
  scheme = 'light',
  initial,
  children,
  actAsCoordinator: initialCoordinator = false,
  ...props
}: Partial<ComponentProps<typeof CoordinatorProfileDialog>> & {
  scheme?: 'light' | 'dark';
  initial?: string;
  children?: ReactNode;
}) {
  const [profile, setProfile] = useState(initial);
  const [actAsCoordinator, setActAsCoordinator] = useState(initialCoordinator);
  useEffect(() => {
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute(THEME_ATTRIBUTE);
    applyTheme(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute(THEME_ATTRIBUTE);
      else root.setAttribute(THEME_ATTRIBUTE, previousName);
    };
  }, [scheme]);
  return (
    <div className="min-h-screen bg-po-bg text-po-text">
      {children ?? (
        <CoordinatorProfileDialog
          profiles={PROFILES}
          status="ready"
          profile={profile}
          onProfile={setProfile}
          actAsCoordinator={actAsCoordinator}
          onActAsCoordinator={setActAsCoordinator}
          onNewProfile={() => undefined}
          onCreate={() => undefined}
          onRetry={() => undefined}
          onClose={() => undefined}
          {...props}
        />
      )}
    </div>
  );
}

export const Playground = { render: () => <Target /> };
export const Selected = { render: () => <Target initial={WORK_PROFILE} /> };
export const Workspace = { render: () => <Target workspaceName="sample-site" /> };
export const ActAsCoordinator = { render: () => <Target initial={WORK_PROFILE} actAsCoordinator /> };
export const CoordinatorTaken = {
  render: () => (
    <Target
      initial={WORK_PROFILE}
      workspaceName="sample-site"
      coordinatorBlocked="sample-site already has a coordinator."
    />
  ),
};
export const Loading = { render: () => <Target profiles={[]} status="loading" /> };
export const Empty = { render: () => <InlineTarget /> };
export const Unavailable = { render: () => <Target profiles={[]} status="unavailable" /> };
export const Creating = { render: () => <Target initial={WORK_PROFILE} pending /> };
export const Failed = {
  render: () => <Target initial={WORK_PROFILE} error="The assistant could not be created. Try again." />,
};
export const Dark = { render: () => <Target scheme="dark" /> };

/** Deterministic interaction fixtures for the same view used in production. No API calls. */
function InlineTarget({
  initialStep = 'empty',
  scheme = 'light',
  pending = false,
  error = '',
}: {
  initialStep?: 'empty' | 'profile' | 'selected';
  scheme?: 'light' | 'dark';
  pending?: boolean;
  error?: string;
}) {
  const [step, setStep] = useState(initialStep);
  const [open, setOpen] = useState(true);
  const [value, setValue] = useState<CreateProfileInput>({
    displayName: initialStep === 'empty' ? '' : 'Rhea',
    alias: initialStep === 'empty' ? '' : 'rhea',
    preset: 'focused',
  });
  return (
    <Target scheme={scheme}>
      {!open ? (
        <p className="p-4 text-base text-po-dim">Preview closed.</p>
      ) : (
        <CoordinatorProfileDialog
          profiles={
            step === 'selected'
              ? [{ name: value.alias, identity: { name: value.displayName }, sourceId: FILE_PROFILE_SOURCE }]
              : []
          }
          status="ready"
          profile={step === 'selected' ? value.alias : undefined}
          pending={pending}
          error={error}
          profileForm={
            step === 'profile'
              ? {
                  value,
                  onChange: setValue,
                  onBack: () => setStep('empty'),
                  onSave: () => {
                    if (!error) setStep('selected');
                  },
                }
              : undefined
          }
          onProfile={() => undefined}
          onActAsCoordinator={() => undefined}
          onNewProfile={() => setStep('profile')}
          onCreate={() => setOpen(false)}
          onRetry={() => undefined}
          onClose={() => setOpen(false)}
        />
      )}
    </Target>
  );
}

export const EmptyDark = { render: () => <InlineTarget scheme="dark" /> };
export const CreateProfile = { render: () => <InlineTarget initialStep="profile" /> };
export const CreateProfileDark = { render: () => <InlineTarget initialStep="profile" scheme="dark" /> };
export const ProfileCreated = { render: () => <InlineTarget initialStep="selected" /> };
export const ProfileCreatedDark = { render: () => <InlineTarget initialStep="selected" scheme="dark" /> };
export const SavingProfile = { render: () => <InlineTarget initialStep="profile" pending /> };
export const ProfileCreationFailed = {
  render: () => <InlineTarget initialStep="profile" error="Another profile uses this ID. Choose a different one." />,
};
export const SavedProfileUnavailable = { render: () => <Target profiles={[]} savedProfile="rhea" /> };

function RoleImpact({ conflict }: { conflict?: 'busy' | 'incumbent' }) {
  const [refreshed, setRefreshed] = useState(false);
  const person = refreshed && conflict === 'incumbent' ? 'Morgan' : 'Rowan';
  return (
    <main className="min-h-screen bg-po-bg p-4">
      <h1 className="text-po-hi">Build coordinator seat</h1>
      <Dialog defaultOpen>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {person} as coordinator?</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              Build’s coordinator seat will become unassigned. {person} stays dormant. This does not approve or clear a
              repository approval.
            </DialogDescription>
            <p className="text-po-dim">No downstream workspaces are affected.</p>
            {conflict && !refreshed ? (
              <p role="status" className="text-po-yellow">
                {conflict === 'busy'
                  ? 'This session is busy. Review the current impact before trying again.'
                  : 'The coordinator changed. Review the current seat before confirming.'}
              </p>
            ) : null}
            <DialogFooter className="flex-wrap">
              <DialogClose asChild>
                <Button className="min-h-11">Cancel</Button>
              </DialogClose>
              {conflict && !refreshed ? (
                <Button className="min-h-11" variant="primary" onClick={() => setRefreshed(true)}>
                  Refresh impact
                </Button>
              ) : (
                <DialogClose asChild>
                  <Button className="min-h-11" variant="primary">
                    Remove {person} as coordinator
                  </Button>
                </DialogClose>
              )}
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </main>
  );
}
export const DormantRoleRemoval = { tags: ['mockup'], render: () => <RoleImpact /> };
export const DormantRoleRemovalDark = {
  tags: ['mockup'],
  render: () => (
    <Target scheme="dark">
      <RoleImpact />
    </Target>
  ),
};
export const RoleRemovalBusy = { tags: ['mockup'], render: () => <RoleImpact conflict="busy" /> };
export const RoleIncumbentChanged = { tags: ['mockup'], render: () => <RoleImpact conflict="incumbent" /> };
