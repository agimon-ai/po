import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
} from '@agimon-ai/po-web-components';
import type { CSSProperties } from 'react';

import type { SharingPerson, SharingPermission } from '../../lib/sessionSharing';

export interface SharingForm {
  visibility: 'private' | 'team';
  grants: Record<string, SharingPermission>;
}
export interface SessionSharingViewProps {
  open: boolean;
  sessionName: string;
  hostName: string;
  teamName: string;
  owner?: SharingPerson;
  people: readonly SharingPerson[];
  draft: SharingForm;
  loading?: boolean;
  saving?: boolean;
  readOnly?: boolean;
  namedOnly?: boolean;
  inheritedFrom?: string;
  unavailable?: boolean;
  error?: string;
  style?: CSSProperties;
  onDraft: (draft: SharingForm) => void;
  onSave: () => void;
  onClose: () => void;
  onRetry?: () => void;
}

/** The approved composition, with data and actions supplied by its host. */
export function SessionSharingView({
  open,
  sessionName,
  hostName,
  teamName,
  owner,
  people,
  draft,
  loading = false,
  saving = false,
  readOnly = false,
  namedOnly = false,
  inheritedFrom,
  unavailable = false,
  error,
  style,
  onDraft,
  onSave,
  onClose,
  onRetry,
}: SessionSharingViewProps) {
  const t = useT();
  const locked = readOnly || inheritedFrom !== undefined || unavailable;
  const busy = loading || saving;
  const teammates = people.filter((person) => person.subject !== owner?.subject);
  const change = (subject: string, permission: SharingPermission) =>
    onDraft({ ...draft, grants: { ...draft.grants, [subject]: permission } });
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <DialogContent style={style}>
        <DialogHeader dismissible={!saving} closeLabel={t('webDashboard.session.sharingClose', 'Close sharing')}>
          <div className="flex min-w-0 flex-col gap-1">
            <DialogTitle>{t('webDashboard.session.sharingTitle', 'Share session')}</DialogTitle>
            <DialogDescription>
              {sessionName} · {hostName} · {teamName}
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody>
          {loading ? (
            <output className="flex items-center gap-2 text-base text-po-dim">
              <Spinner className="size-3.5" /> {t('webDashboard.session.sharingReading', 'Reading sharing permissions')}
            </output>
          ) : unavailable ? (
            <>
              <p role="alert" className="text-sm text-po-red">
                {error || t('webDashboard.session.sharingUnavailable', 'Sharing permissions are unavailable.')}
              </p>
              {onRetry ? (
                <Button variant="ghost" onClick={onRetry}>
                  {t('webDashboard.session.tryAgain', 'Try again')}
                </Button>
              ) : null}
            </>
          ) : (
            <>
              {inheritedFrom ? (
                <p className="text-base text-po-dim">
                  {t(
                    'webDashboard.session.sharingInherited',
                    'This child uses the sharing permissions of {parent}. Change sharing on the parent session.',
                    { parent: inheritedFrom },
                  )}
                </p>
              ) : null}
              <div className="flex flex-col gap-2">
                <Label htmlFor="session-visibility">
                  {t('webDashboard.session.sharingWhoCanView', 'Who can view')}
                </Label>
                <Select
                  value={draft.visibility}
                  onValueChange={(visibility) =>
                    onDraft({ ...draft, visibility: visibility as SharingForm['visibility'] })
                  }
                  disabled={locked || busy || namedOnly}
                >
                  <SelectTrigger id="session-visibility" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent style={style}>
                    <SelectItem value="private">{t('webDashboard.session.sharingPrivate', 'Private')}</SelectItem>
                    <SelectItem value="team">
                      {t('webDashboard.session.sharingTeamCanView', 'Team can view')}
                    </SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-sm text-po-dim">
                  {draft.visibility === 'team'
                    ? t(
                        'webDashboard.session.sharingTeamDescription',
                        'Everyone in {team} can view. Only people marked Can interact can prompt, stop or run.',
                        { team: teamName },
                      )
                    : t(
                        'webDashboard.session.sharingPrivateDescription',
                        'Only you and the people you add can view. Nothing is public.',
                      )}
                </p>
              </div>
              <div className="flex flex-col gap-3 border-t border-po-border-soft pt-4">
                <h2 className="text-base font-semibold text-po-hi">
                  {t('webDashboard.session.sharingPeople', 'People with access')}
                </h2>
                {owner ? (
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-base font-medium text-po-hi">
                        {owner.name}
                        {owner.you ? ` ${t('webDashboard.session.sharingOwnerYou', '(you)')}` : ''}
                      </p>
                      <p className="text-sm text-po-dim">{owner.email}</p>
                    </div>
                    <span className="text-sm text-po-dim">{t('webDashboard.session.sharingOwner', 'Owner')}</span>
                  </div>
                ) : null}
                {teammates.length === 0 ? (
                  <p className="text-sm text-po-dim">
                    {t('webDashboard.session.sharingNoMembers', 'No other members in {team} yet.', { team: teamName })}
                  </p>
                ) : (
                  teammates
                    .filter((person) => person.subject in draft.grants)
                    .map((person) => (
                      <div key={person.subject} className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-base font-medium text-po-hi">{person.name}</p>
                          <p className="truncate text-sm text-po-dim">{person.email}</p>
                        </div>
                        <Select
                          value={draft.grants[person.subject]}
                          disabled={locked || busy}
                          onValueChange={(value) => change(person.subject, value as SharingPermission)}
                        >
                          <SelectTrigger
                            aria-label={t('webDashboard.session.sharingAccessFor', 'Access for {name}', {
                              name: person.name,
                            })}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent style={style}>
                            <SelectItem value="view">{t('webDashboard.session.sharingCanView', 'Can view')}</SelectItem>
                            <SelectItem value="interact">
                              {t('webDashboard.session.sharingCanInteract', 'Can interact')}
                            </SelectItem>
                            <SelectItem value="none">
                              {draft.visibility === 'team'
                                ? t('webDashboard.session.sharingNoAddedAccess', 'No added access')
                                : t('webDashboard.session.sharingRemoveAccess', 'Remove access')}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    ))
                )}
                {!locked && teammates.some((person) => !(person.subject in draft.grants)) ? (
                  <Select value="" disabled={busy} onValueChange={(subject) => change(subject, 'view')}>
                    <SelectTrigger
                      className="w-full"
                      aria-label={t('webDashboard.session.sharingAddTeammate', 'Add a teammate')}
                    >
                      <SelectValue placeholder={t('webDashboard.session.sharingAddTeammate', 'Add a teammate')} />
                    </SelectTrigger>
                    <SelectContent style={style}>
                      {teammates
                        .filter((person) => !(person.subject in draft.grants))
                        .map((person) => (
                          <SelectItem key={person.subject} value={person.subject}>
                            {person.name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                ) : null}
              </div>
              {draft.visibility === 'team' ? (
                <p className="text-sm text-po-dim">
                  {t(
                    'webDashboard.session.sharingRemovingNote',
                    'Removing added access does not remove Team view access. Choose Private to limit viewing to named people.',
                  )}
                </p>
              ) : null}
              <p className="text-sm text-po-dim">
                {locked
                  ? t('webDashboard.session.sharingOwnerOnly', 'Only the session owner can change sharing.')
                  : t(
                      'webDashboard.session.sharingChangesApply',
                      'Changes apply when you save. There are no public links.',
                    )}
              </p>
              <p className="text-sm text-po-dim">
                {t(
                  'webDashboard.session.sharingPrivateNote',
                  'Private means hidden in Po, not isolated files or processes on this shared computer.',
                )}
              </p>
              {error ? (
                <p role="alert" className="text-sm text-po-red">
                  {error}
                </p>
              ) : null}
              {onRetry && error ? (
                <Button variant="ghost" onClick={onRetry}>
                  {t('webDashboard.session.tryAgain', 'Try again')}
                </Button>
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogFooter className="justify-end px-4 pb-4">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {locked ? t('webDashboard.session.close', 'Close') : t('webDashboard.session.cancel', 'Cancel')}
          </Button>
          {!locked ? (
            <Button
              variant="primary"
              disabled={busy}
              loading={saving}
              loadingLabel={t('webDashboard.session.sharingSaving', 'Saving sharing')}
              onClick={onSave}
            >
              {t('webDashboard.session.saveChanges', 'Save changes')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
