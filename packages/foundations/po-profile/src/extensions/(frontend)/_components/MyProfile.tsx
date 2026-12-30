import { useT, type t as Translate } from '@agimon-ai/po-core/web';
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  KebabIcon,
  Input,
  Label,
  Textarea,
  EmptyState,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
} from '@agimon-ai/po-web-components';

import { myProfileCopy, type MyProfileProps } from './myProfileTypes';

export function MyProfile(props: MyProfileProps) {
  const {
    draft,
    status,
    picking,
    invalid,
    prefilled,
    synced,
    avatar,
    avatarUnavailable,
    message: customMessage,
    notice,
    latest,
    canKeepDraft,
    onChange,
    onSave,
    onRetry,
    onReviewLatest,
    onKeepDraft,
    onUseLatest,
    onChooseImage,
    onRemoveImage,
  } = props;
  const t = useT();
  if (props.accountBacked) return <AccountMyProfile {...props} />;
  const {
    myProfileFields,
    profileDisclosure,
    globalProfileDisclosure,
    globalFieldsNote,
    memoryDisclosure,
    profileStateCopy,
  } = myProfileCopy(t);
  const blocked = ['saving', 'conflict', 'unavailable', 'loading'].includes(status) || picking === true;
  const message =
    customMessage ?? (status in profileStateCopy ? profileStateCopy[status as keyof typeof profileStateCopy] : '');
  return (
    <div className="min-h-screen w-full bg-po-bg p-6 font-sans text-base text-po-text">
      <form
        className="mx-auto flex max-w-xl flex-col gap-5"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!blocked) onSave();
        }}
      >
        <header className="flex flex-col gap-2">
          <h1 className="text-lg font-semibold text-po-hi">{t('profile.ui.myProfile', 'My profile')}</h1>
          <p className="text-sm text-po-dim">
            {t('profile.ui.helpPoWorkWithYouYourWay', 'Help Po work with you, your way.')}
          </p>
          <p className="text-sm leading-relaxed text-po-dim">{synced ? globalProfileDisclosure : profileDisclosure}</p>
        </header>
        {status === 'loading' || status === 'unavailable' ? (
          <div className="flex flex-col gap-3 border-y border-po-border-soft py-4" role="status">
            <p className="text-sm text-po-dim">{message}</p>
            {status === 'unavailable' ? (
              <Button type="button" variant="outline" className="self-start" onClick={() => onRetry()}>
                {t('profile.ui.tryAgain', 'Try again')}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <section aria-label={t('profile.ui.avatar', 'Avatar')} className="flex flex-col gap-2">
              <Label>{t('profile.ui.avatar', 'Avatar')}</Label>
              <div className="flex items-center gap-3">
                <Avatar className="h-12 w-12">
                  {avatar ? <AvatarImage src={avatar} alt={t('profile.ui.yourAvatar', 'Your avatar')} /> : null}
                  <AvatarFallback className="text-base">
                    {draft.name.trim()
                      ? draft.name
                          .trim()
                          .split(/\s+/u)
                          .slice(0, 2)
                          .map((part) => part[0])
                          .join('')
                      : '?'}
                  </AvatarFallback>
                </Avatar>
                {avatar ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        aria-label={t('profile.ui.avatarActions', 'Avatar actions')}
                        disabled={blocked}
                      >
                        <KebabIcon />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuItem disabled={!onChooseImage} onSelect={onChooseImage}>
                        {t('profile.ui.changeImage', 'Change image')}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={onRemoveImage}>
                        {t('profile.ui.removeImage', 'Remove image')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <Button type="button" variant="outline" disabled={blocked || !onChooseImage} onClick={onChooseImage}>
                    {t('profile.ui.chooseImage', 'Choose image')}
                  </Button>
                )}
              </div>
              <p className="text-sm text-po-dim">
                {avatarUnavailable
                  ? t(
                      'profile.ui.imageSelectionIsNotAvailableInThisClientYou',
                      'Image selection is not available in this client. You can still edit your profile.',
                    )
                  : t(
                      'profile.ui.optionalUploadAnImageFromYourDeviceNotA',
                      'Optional. Upload an image from your device, not a URL.',
                    )}
              </p>
            </section>
            {synced ? (
              <p id="my-profile-global-note" className="text-sm text-po-dim">
                {globalFieldsNote}
              </p>
            ) : null}
            {myProfileFields.map((field) => {
              const error = field.key === 'name' && invalid;
              const description = `${field.key}-hint`;
              const shared = {
                id: `my-profile-${field.key}`,
                value: draft[field.key],
                placeholder: field.placeholder,
                disabled: blocked,
                readOnly: synced,
                maxLength: field.limit,
                'aria-invalid': error,
                'aria-describedby': synced ? 'my-profile-global-note' : description,
                onChange: (event: { target: { value: string } }) => {
                  onChange(field.key, event.target.value);
                },
              };
              return (
                <div key={field.key} className="flex flex-col gap-2">
                  <Label htmlFor={shared.id}>
                    {field.label}
                    {field.key === 'name' && !synced ? t('profile.person.required', ' (required)') : ''}
                  </Label>
                  {'rows' in field ? <Textarea {...shared} rows={field.rows} /> : <Input {...shared} />}
                  {synced ? null : (
                    <p id={description} className={error ? 'text-sm text-po-red' : 'text-sm text-po-dim'}>
                      {error
                        ? profileStateCopy.validation
                        : 'help' in field
                          ? field.help
                          : t('profile.person.maxCharacters', 'Up to {limit} characters.', { limit: field.limit })}
                    </p>
                  )}
                  {field.key === 'name' && prefilled ? (
                    <p className="text-sm text-po-dim">
                      {t(
                        'profile.ui.suggestedFromYourSignedInAccountYouCanChange',
                        'Suggested from your signed-in account. You can change it.',
                      )}
                    </p>
                  ) : null}
                </div>
              );
            })}
            <section
              className="flex flex-col gap-2 border-t border-po-border-soft pt-4"
              aria-label={t('profile.ui.sharedMemoryDisclosure', 'Shared memory disclosure')}
            >
              <h2 className="text-base font-semibold text-po-magenta">
                {t('profile.ui.sharedConversationSharedMemory', 'Shared conversation, shared memory')}
              </h2>
              <p className="text-sm leading-relaxed text-po-dim">{memoryDisclosure}</p>
            </section>
            {status === 'conflict' ? (
              <div
                role="status"
                className="flex flex-col gap-3 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3"
              >
                <p className="text-sm text-po-hi">{message}</p>
                {latest ? (
                  <div className="flex flex-col gap-2">
                    <h3 className="text-base font-semibold">
                      {t('profile.ui.latestOnThisHost', 'Latest on this host')}
                    </h3>
                    {myProfileFields.map((field) => (
                      <p key={field.key} className="text-sm text-po-dim">
                        {field.label}:{' '}
                        {field.key === 'occupation'
                          ? latest.role
                          : latest[field.key] || t('profile.person.empty', '(empty)')}
                      </p>
                    ))}
                    <p className="text-sm text-po-dim">
                      {t('profile.ui.avatarCopy', 'Avatar:')}
                      {latest.avatar ? t('profile.ui.imageSet', 'Image set') : t('profile.ui.noImage', 'No image')}
                    </p>
                    {latest.avatar ? (
                      <Avatar className="h-12 w-12">
                        <AvatarImage src={latest.avatar} alt={t('profile.ui.latestAvatar', 'Latest avatar')} />
                      </Avatar>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" variant="outline" disabled={canKeepDraft === false} onClick={onKeepDraft}>
                        {t('profile.ui.keepMyDraft', 'Keep my draft')}
                      </Button>
                      <Button type="button" variant="outline" onClick={onUseLatest}>
                        {t('profile.ui.useLatestInstead', 'Use latest instead')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button type="button" variant="outline" className="self-start" onClick={onReviewLatest}>
                    {t('profile.ui.reviewLatest', 'Review latest')}
                  </Button>
                )}
              </div>
            ) : null}
            {status === 'failed' ? (
              <div className="flex flex-col gap-2">
                <p role="alert" className="text-sm text-po-red">
                  {message}
                </p>
                <Button type="button" variant="outline" className="self-start" onClick={onReviewLatest}>
                  {t('profile.ui.reviewLatest', 'Review latest')}
                </Button>
              </div>
            ) : null}
            <div className="flex items-center gap-3 border-t border-po-border-soft pt-4">
              <Button type="submit" variant="primary" disabled={blocked}>
                {status === 'saving'
                  ? t('profile.ui.savingCopy', 'Saving…')
                  : t('profile.ui.saveProfile', 'Save profile')}
              </Button>
              <p role="status" className="text-sm text-po-dim">
                {status === 'saving'
                  ? message
                  : t('profile.ui.onlyYouCanEditYourProfile', 'Only you can edit your profile.')}
              </p>
            </div>
          </>
        )}
        {notice ? (
          <p role="status" className="text-sm text-po-dim">
            {notice}
          </p>
        ) : null}
      </form>
    </div>
  );
}

/** Account-backed presentation shared by the live settings panel and its approved stories. */
export function AccountMyProfile(props: MyProfileProps & { translate?: typeof Translate }) {
  const currentT = useT();
  const t = props.translate ?? currentT;
  const copy = (key: string, fallback: string) => t(`cloudSettings.profile.${key}`, fallback);
  const busy = props.status === 'saving' || props.picking === true;
  const blocked = busy || ['loading', 'unavailable'].includes(props.status);
  const fields = [
    { key: 'name', label: copy('name', 'Name'), limit: 80 },
    { key: 'occupation', label: copy('role', 'Role'), limit: 120 },
    { key: 'objective', label: copy('objective', 'Objective'), limit: 240 },
    { key: 'aboutMe', label: copy('about', 'About me'), limit: 400 },
  ] as const;
  return (
    <SettingsPage>
      <SettingsHeader>
        {!props.embedded && <SettingsTitle>{copy('title', 'My profile')}</SettingsTitle>}
        <SettingsDescription>{copy('description', 'Help Po work with you, your way.')}</SettingsDescription>
        <SettingsDescription>
          {copy('scope', 'Stored in your account for this org. Visible to agents. Changes reach new sessions.')}
        </SettingsDescription>
      </SettingsHeader>
      {props.status === 'loading' ? (
        <p role="status">{t('profile.person.loading', 'Loading your profile…')}</p>
      ) : props.status === 'unavailable' ? (
        <EmptyState
          size="compact"
          tone="error"
          title={t('cloudSettings.profile.unavailable', 'Could not load your profile. Try again.')}
          action={{ label: copy('tryAgain', 'Try again'), onAction: props.onRetry }}
        />
      ) : (
        <>
          <section className="flex flex-col gap-3" aria-label={copy('avatar', 'Account avatar')}>
            <Label>{copy('avatar', 'Account avatar')}</Label>
            <div className="flex flex-wrap items-center gap-3">
              <Avatar className="size-12">
                {props.avatar ? (
                  <AvatarImage src={props.avatar} alt={t('profile.ui.yourAvatar', 'Your avatar')} />
                ) : null}
                <AvatarFallback>
                  {props.draft.name
                    .trim()
                    .split(/\s+/u)
                    .slice(0, 2)
                    .map((part) => part[0])
                    .join('')}
                </AvatarFallback>
              </Avatar>
              <Button variant="outline" disabled={blocked || !props.onChooseImage} onClick={props.onChooseImage}>
                {props.avatar ? copy('replace', 'Replace image') : copy('upload', 'Upload image')}
              </Button>
              {props.avatar && (
                <Button variant="ghost" disabled={blocked} onClick={props.onRemoveImage}>
                  {copy('remove', 'Remove image')}
                </Button>
              )}
            </div>
            <p className="text-sm text-po-dim">
              {copy('imageHelp', 'Images only. Your avatar is stored separately from your profile settings.')}
            </p>
            {props.avatarError && (
              <p role="alert" className="text-sm text-po-red">
                {props.message}
              </p>
            )}
          </section>
          <div className="flex flex-col gap-5">
            {fields.map((field, i) => {
              const shared = {
                id: `person-${i === 1 ? 'role' : i === 3 ? 'about' : field.key}`,
                value: props.draft[field.key],
                maxLength: field.limit,
                disabled: blocked,
                onChange: (event: { target: { value: string } }) => props.onChange(field.key, event.target.value),
              };
              return (
                <div key={field.key} className="flex flex-col gap-2">
                  <Label htmlFor={shared.id}>{field.label}</Label>
                  {i < 2 ? <Input {...shared} /> : <Textarea {...shared} rows={3} />}
                </div>
              );
            })}
          </div>
          {props.status === 'failed' && !props.avatarError && (
            <EmptyState
              size="compact"
              tone="error"
              title={props.message ?? copy('error', 'Your profile could not be saved. Your draft is kept.')}
              action={{ label: copy('tryAgain', 'Try again'), onAction: props.onSave }}
            />
          )}
          {props.status === 'conflict' && (
            <p role="status" className="text-sm text-po-dim">
              {copy(
                'conflict',
                'Another tab saved first. Your draft is kept. Reload to review the latest version before replacing your draft.',
              )}
            </p>
          )}
          {props.latest && (
            <section className="flex flex-col gap-3">
              <h2 className="font-semibold text-po-hi">
                {t('cloudSettings.profile.latestSavedVersion', 'Latest saved version')}
              </h2>
              {fields.map((field) => (
                <p key={field.key} className="text-sm text-po-dim">
                  {field.label}: {field.key === 'occupation' ? props.latest!.role : props.latest![field.key]}
                </p>
              ))}
              <div className="flex flex-wrap gap-3">
                <Button variant="outline" disabled={props.canKeepDraft === false} onClick={props.onKeepDraft}>
                  {t('profile.ui.keepMyDraft', 'Keep my draft')}
                </Button>
                <Button variant="outline" onClick={props.onUseLatest}>
                  {t('profile.ui.useLatestInstead', 'Use latest instead')}
                </Button>
              </div>
            </section>
          )}
          {props.status === 'saving' || props.status === 'saved' ? (
            <p role="status" className="text-sm text-po-dim">
              {copy(props.status, props.status === 'saving' ? 'Saving…' : 'Saved. Changes reach new sessions.')}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <Button
              variant="primary"
              disabled={blocked || props.dirty === false || props.status === 'saved' || props.status === 'conflict'}
              onClick={props.onSave}
            >
              {copy(busy ? 'saving' : 'save', busy ? 'Saving…' : 'Save')}
            </Button>
            {props.status === 'conflict' && (
              <Button variant="outline" disabled={busy} onClick={props.onReviewLatest}>
                {copy('reload', 'Reload')}
              </Button>
            )}
          </div>
        </>
      )}
    </SettingsPage>
  );
}
