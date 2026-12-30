import { useT } from '@agimon-ai/po-core/web';
import { Effect } from 'effect';
import { useEffect, useId, useRef, useState } from 'react';

import { ChevronDownIcon, LockIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import {
  effectiveProfile,
  inlineProfileIcon,
  loadProfileCatalog,
  type ProfileChoice,
  profileChoiceLabel,
  profileChoiceOf,
  type ProfilePickerProfile,
  type ProfilePickerState,
  type ProfilePickerStatus,
  profilePickerItems,
  profileValueOf,
  DEFAULT_PROFILE_VALUE,
} from '../lib/profilePicker';
import { AgentAvatar } from './AgentAvatar';
import { Button } from './Button';
import { PickerContent } from './Picker';
import { Popover, PopoverTrigger } from './Popover';
import { Spinner } from './Spinner';

export interface ProfilePickerProps {
  profiles: readonly ProfilePickerProfile[];
  status: ProfilePickerStatus;
  /** `undefined`: not chosen. `null`: explicit No profile. A string: that profile. */
  value: ProfileChoice;
  onChange: (choice: ProfileChoice) => void;
  /** The listed profile the default resolves to, when the host can say. */
  defaultProfile?: string;
  /** Only named profiles, with no default or No profile option. */
  required?: boolean;
  disabled?: boolean;
  /** Opens the list on first render, for stories. */
  defaultOpen?: boolean;
  id?: string;
  className?: string;
}

/**
 * Chooses the profile a new session starts with.
 *
 * It never chooses for the person: a launch with nothing picked leaves the
 * workspace default eligible, and No profile is its own explicit row. The
 * list can still be filling in while the person decides, and a source that
 * did not load is said plainly instead of leaving the list quietly short.
 */
export function ProfilePicker({
  profiles,
  status,
  value,
  onChange,
  defaultProfile,
  required = false,
  disabled,
  defaultOpen = false,
  id,
  className,
}: ProfilePickerProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const labelId = useId();
  const noteId = useId();
  const byValue = new Map(profiles.map((profile) => [profileValueOf(profile.name), profile]));
  const defaulted = effectiveProfile(undefined, profiles, defaultProfile);
  const privateMark = (
    <span className="flex items-center gap-1">
      <LockIcon aria-hidden className="size-3" />
      {t('webComponents.profilePicker.private', 'Private')}
    </span>
  );
  const items = profilePickerItems(profiles, defaultProfile)
    .filter((item) => !required || byValue.has(item.value))
    .map((item) => {
      const profile = byValue.get(item.value);
      const isPrivate = profile?.private ?? (item.value === DEFAULT_PROFILE_VALUE && defaulted?.private);
      return {
        ...item,
        // A profile's own face: its inline avatar, otherwise initials. The default and No profile rows have none.
        ...(profile
          ? {
              lead: (
                <AgentAvatar
                  name={item.title}
                  seed={profile.name}
                  image={inlineProfileIcon(profile.identity?.icon)}
                  size="sm"
                />
              ),
            }
          : {}),
        ...(isPrivate ? { trail: privateMark } : {}),
        props: { 'data-testid': `profile-option-${item.value}` },
      };
    });
  const chosen = required && typeof value !== 'string' ? undefined : effectiveProfile(value, profiles, defaultProfile);
  return (
    <div data-slot="profile-picker" data-testid="profile-picker" className={cn('flex flex-col gap-1', className)}>
      <span id={labelId} className="text-base font-medium text-po-text">
        {required
          ? t('webComponents.profilePicker.label', 'Profile')
          : t('webComponents.profilePicker.labelOptional', 'Profile (optional)')}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            variant="outline"
            data-testid="profile-picker-trigger"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-labelledby={labelId}
            aria-describedby={chosen?.private ? noteId : undefined}
            disabled={disabled || (required && profiles.length === 0)}
            className="w-full justify-between px-2.5 text-po-text"
          >
            <span className="truncate">
              {required && typeof value !== 'string'
                ? t('webComponents.profilePicker.choose', 'Choose a profile')
                : profileChoiceLabel(value, profiles, defaultProfile)}
            </span>
            {status === 'loading' ? (
              <Spinner className="size-3 shrink-0" />
            ) : (
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
            )}
          </Button>
        </PopoverTrigger>
        <PickerContent
          side="bottom"
          align="start"
          data-testid="profile-picker-list"
          title={t('webComponents.profilePicker.label', 'Profile')}
          meta={
            status === 'loading'
              ? t('webComponents.profilePicker.metaLoading', 'loading')
              : t('webComponents.profilePicker.available', '{count} available', { count: profiles.length })
          }
          items={items}
          value={[profileValueOf(value)]}
          filterable={items.length > 9}
          filterPlaceholder={t('webComponents.profilePicker.filter', 'Filter profiles')}
          className="w-[min(360px,calc(100vw-24px))]"
          onSelect={(next) => {
            onChange(profileChoiceOf(next));
            setOpen(false);
          }}
        />
      </Popover>
      {chosen?.private ? (
        <p
          id={noteId}
          data-testid="profile-picker-private-note"
          className="flex items-center gap-1 text-sm text-po-dim"
        >
          <LockIcon aria-hidden className="size-3 shrink-0" />
          {t('webComponents.profilePicker.privateNote', 'Only you can see sessions started with this profile.')}
        </p>
      ) : null}
      {status === 'loading' ? (
        <p role="status" className="text-sm text-po-dim">
          {t('webComponents.profilePicker.loading', 'Loading profiles…')}
        </p>
      ) : status === 'unavailable' ? (
        <p role="status" data-testid="profile-picker-note" className="text-sm text-po-dim">
          {profiles.length === 0
            ? t('webComponents.profilePicker.loadFailed', 'Profiles could not be loaded.')
            : t('webComponents.profilePicker.loadPartial', 'Some profiles could not be loaded.')}{' '}
          {required
            ? null
            : t('webComponents.profilePicker.unavailableNote', 'You can still start a session without one.')}
        </p>
      ) : required && profiles.length === 0 ? (
        <p role="status" className="text-sm text-po-dim">
          {t('webComponents.profilePicker.noneAvailable', 'No profiles are available on this computer yet.')}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Loads the profile list for one target, such as a workspace, and reloads when `key` changes.
 * Undefined while no loader exists, so a host that offers none shows no picker.
 * Never chooses a profile; an unreachable server is "unavailable" with nothing listed.
 */
export function useProfileCatalog(
  key: string,
  load: ((signal: AbortSignal) => Promise<unknown>) | undefined,
): { status: ProfilePickerStatus; profiles: readonly ProfilePickerProfile[]; defaultProfile?: string } | undefined {
  const [loaded, setLoaded] = useState<{ key: string; state: ProfilePickerState } | undefined>();
  // The newest loader without restarting the request each time a host rebuilds it; declared first so it runs first.
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });
  const enabled = load !== undefined;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const request = (signal: AbortSignal): Promise<unknown> =>
      latest.current?.(signal) ?? Effect.runPromise(Effect.undefined);
    void loadProfileCatalog(request, controller.signal).then((state) => {
      if (state !== undefined) setLoaded({ key, state });
    });
    return () => controller.abort();
  }, [key, enabled]);
  if (!enabled) return undefined;
  return loaded?.key === key ? loaded.state : { status: 'loading', profiles: [] };
}
