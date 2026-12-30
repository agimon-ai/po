import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  ProfilePicker,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type ProfilePickerProfile,
  type ProfilePickerStatus,
} from '@agimon-ai/po-web-components';
import { useId } from 'react';

import type { CreateProfileInput } from '../../lib/hubApi';

// These IDs match the profile API's existing persona presets. The server owns their full personality text.
const PERSONALITIES = ['focused', 'friendly', 'creative', 'persuasive'] as const;

function personality(
  id: (typeof PERSONALITIES)[number],
  t: ReturnType<typeof useT>,
): { label: string; description: string } {
  switch (id) {
    case 'focused':
      return {
        label: t('webDashboard.profile.personality.focused', 'Focused'),
        description: t(
          'webDashboard.profile.personality.focusedDescription',
          'A precise coding partner that keeps work small and verified.',
        ),
      };
    case 'friendly':
      return {
        label: t('webDashboard.profile.personality.friendly', 'Friendly'),
        description: t(
          'webDashboard.profile.personality.friendlyDescription',
          'A warm everyday assistant that explains things plainly.',
        ),
      };
    case 'creative':
      return {
        label: t('webDashboard.profile.personality.creative', 'Creative'),
        description: t(
          'webDashboard.profile.personality.creativeDescription',
          'A marketing partner that offers fresh angles and options.',
        ),
      };
    case 'persuasive':
      return {
        label: t('webDashboard.profile.personality.persuasive', 'Persuasive'),
        description: t(
          'webDashboard.profile.personality.persuasiveDescription',
          'A sales partner that frames value and drives to the next step.',
        ),
      };
  }
}

/** Creates an assistant from a profile, optionally as the coordinator. A missing default is a choice to make here, not a failure in the rail. */
export function CoordinatorProfileDialog({
  profiles,
  status,
  profile,
  workspaceName,
  actAsCoordinator = false,
  coordinatorBlocked,
  pending = false,
  error = '',
  savedProfile,
  profileForm,
  onProfile,
  onActAsCoordinator,
  onNewProfile,
  onCreate,
  onRetry,
  onClose,
}: {
  profiles: readonly ProfilePickerProfile[];
  status: ProfilePickerStatus;
  profile?: string;
  workspaceName?: string;
  actAsCoordinator?: boolean;
  /** Why this assistant cannot act as coordinator, such as an existing one. Absent offers the choice. */
  coordinatorBlocked?: string;
  pending?: boolean;
  error?: string;
  savedProfile?: string;
  profileForm?: {
    value: CreateProfileInput;
    onChange: (value: CreateProfileInput) => void;
    onBack: () => void;
    onSave: () => void;
  };
  onProfile: (profile: string | undefined) => void;
  onActAsCoordinator: (value: boolean) => void;
  onNewProfile: () => void;
  onCreate: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const id = useId();
  const empty = status === 'ready' && profiles.length === 0;
  const chosen = profiles.some((item) => item.name === profile);
  const missingSaved = status === 'ready' && savedProfile && !profiles.some((item) => item.name === savedProfile);
  const message =
    error ||
    (missingSaved
      ? t('webDashboard.profile.savedMissing', 'Profile saved, but it is not available here yet. Retry profiles.')
      : '');
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent key={profileForm ? 'profile' : 'assistant'} width="sm" data-testid="coordinator-profile-dialog">
        <DialogHeader>
          <DialogTitle>
            {profileForm
              ? t('webDashboard.profile.createProfile', 'Create profile')
              : t('webDashboard.profile.createBot', 'Create assistant')}
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {profileForm
              ? t('webDashboard.profile.formDescription', 'Choose a name and how Po works with you.')
              : empty
                ? t(
                    'webDashboard.profile.needsProfile',
                    'Your assistant needs a profile. Create one to choose how Po works with you.',
                  )
                : workspaceName
                  ? t(
                      'webDashboard.profile.chooseInWorkspace',
                      'Choose a profile for a new assistant in {workspace}. This does not change your default profile.',
                      { workspace: workspaceName },
                    )
                  : t(
                      'webDashboard.profile.chooseInHome',
                      'Choose a profile for a new assistant in Home. This does not change your default profile.',
                    )}
          </DialogDescription>
          {profileForm ? (
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (!pending) profileForm.onSave();
              }}
            >
              <label htmlFor={`${id}-name`} className="flex flex-col gap-1 text-base font-medium">
                {t('webDashboard.profile.name', 'Name')}
                <Input
                  id={`${id}-name`}
                  value={profileForm.value.displayName}
                  onChange={(event) => profileForm.onChange({ ...profileForm.value, displayName: event.target.value })}
                  required
                  pattern=".*\S.*"
                  maxLength={80}
                  disabled={pending}
                  autoFocus
                />
              </label>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${id}-alias`} className="text-base font-medium">
                  {t('webDashboard.profile.id', 'Profile ID')}
                </label>
                <Input
                  id={`${id}-alias`}
                  value={profileForm.value.alias}
                  onChange={(event) => profileForm.onChange({ ...profileForm.value, alias: event.target.value })}
                  required
                  pattern="[a-z0-9][a-z0-9\-]{0,39}"
                  maxLength={40}
                  aria-describedby={`${id}-alias-help`}
                  disabled={pending}
                />
                <p id={`${id}-alias-help`} className="text-sm text-po-dim">
                  {t('webDashboard.profile.idHelp', 'Lowercase letters, numbers, and hyphens.')}
                </p>
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${id}-personality`} className="text-base font-medium">
                  {t('webDashboard.profile.personality', 'Personality')}
                </label>
                <Select
                  value={profileForm.value.preset}
                  onValueChange={(value) => {
                    const preset = PERSONALITIES.find((item) => item === value);
                    if (preset) profileForm.onChange({ ...profileForm.value, preset });
                  }}
                  disabled={pending}
                >
                  <SelectTrigger
                    id={`${id}-personality`}
                    aria-describedby={`${id}-personality-help`}
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PERSONALITIES.map((item) => (
                      <SelectItem key={item} value={item}>
                        {personality(item, t).label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p id={`${id}-personality-help`} className="text-sm text-po-dim">
                  {(() => {
                    const preset = PERSONALITIES.find((item) => item === profileForm.value.preset);
                    return preset === undefined ? undefined : personality(preset, t).description;
                  })()}
                </p>
              </div>
              {message ? (
                <p role="alert" className="text-sm text-po-red">
                  {message}
                </p>
              ) : null}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={profileForm.onBack} disabled={pending}>
                  {t('webDashboard.common.back', 'Back')}
                </Button>
                <Button type="submit" variant="primary" disabled={pending} aria-busy={pending}>
                  {pending
                    ? t('webDashboard.common.saving', 'Saving…')
                    : t('webDashboard.profile.save', 'Save profile')}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <>
              {empty ? (
                <p className="text-sm text-po-dim">
                  {t('webDashboard.profile.defaultUnchanged', 'Your default profile stays unchanged.')}
                </p>
              ) : (
                <>
                  <ProfilePicker
                    required
                    profiles={profiles}
                    status={status}
                    value={profile}
                    onChange={(choice) => onProfile(typeof choice === 'string' ? choice : undefined)}
                    disabled={pending}
                  />
                  <Button
                    variant="outline"
                    onClick={onNewProfile}
                    disabled={pending}
                    data-testid="coordinator-new-profile"
                  >
                    {t('webDashboard.profile.new', 'New profile')}
                  </Button>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${id}-coordinator`} className="flex items-center gap-2 text-base">
                      <Checkbox
                        id={`${id}-coordinator`}
                        checked={actAsCoordinator && !coordinatorBlocked}
                        onCheckedChange={(checked) => onActAsCoordinator(checked === true)}
                        disabled={pending || Boolean(coordinatorBlocked)}
                        aria-describedby={`${id}-coordinator-help`}
                        data-testid="assistant-act-as-coordinator"
                      />
                      {t('webDashboard.profile.actAsCoordinator', 'Act as coordinator')}
                    </label>
                    <p id={`${id}-coordinator-help`} className="text-sm text-po-dim">
                      {coordinatorBlocked ||
                        t(
                          'webDashboard.profile.coordinatorHelp',
                          'Oversees the other sessions here and keeps their logbook.',
                        )}
                    </p>
                  </div>
                </>
              )}
              {status === 'unavailable' || missingSaved ? (
                <Button variant="outline" onClick={onRetry} disabled={pending}>
                  {t('webDashboard.profile.retry', 'Retry profiles')}
                </Button>
              ) : null}
              {message ? (
                <p role="alert" className="text-sm text-po-red">
                  {message}
                </p>
              ) : null}
              <DialogFooter>
                <Button variant="outline" onClick={onClose} disabled={pending}>
                  {t('webDashboard.common.cancel', 'Cancel')}
                </Button>
                {empty ? (
                  <Button variant="primary" onClick={onNewProfile} disabled={pending}>
                    {t('webDashboard.profile.createProfile', 'Create profile')}
                  </Button>
                ) : (
                  <Button variant="primary" onClick={onCreate} disabled={pending || status === 'loading' || !chosen}>
                    {pending
                      ? t('webDashboard.common.creating', 'Creating…')
                      : t('webDashboard.profile.createBot', 'Create assistant')}
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
