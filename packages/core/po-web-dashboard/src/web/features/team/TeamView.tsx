import { t, useT } from '@agimon-ai/po-core/web';
import {
  Avatar,
  AvatarFallback,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Label,
  NavTab,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionTitle,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import { type MouseEvent, useState } from 'react';

import { teammateSessions, type TeamHostActivity } from '../../lib/sessionRailModel';

export type TeamRole = 'owner' | 'admin' | 'member';
export type TeamSection = 'overview' | 'members' | 'invitations';

export interface TeamPerson {
  userId?: string;
  title?: string;
  id: string;
  name: string;
  email: string;
  role: TeamRole;
  you?: boolean;
}

export interface TeamInvite {
  id: string;
  email: string;
  role: Exclude<TeamRole, 'owner'>;
  /** Already formatted for the reader, such as "21 Nov". */
  expires: string;
}

export interface TeamViewProps {
  activity?: readonly TeamHostActivity[];
  onOpenSession?: (id: string, name: string) => void;
  section: TeamSection;
  /** Where each tab links; the container passes router paths. */
  href: (section: TeamSection) => string;
  /** Opens a tab in place; a modified click still follows `href`, so a new browser tab works. */
  onSection?: (section: TeamSection) => void;
  name: string;
  role: TeamRole;
  people: readonly TeamPerson[];
  invites: readonly TeamInvite[];
  status: 'loading' | 'ready' | 'error';
  pending?: boolean;
  error?: string;
  /** A quiet confirmation of the last change, such as "Invitation sent to jo@example.com. It expires in 7 days." */
  notice?: string;
  /** Opens a confirmation or the rename field at first render; stories pin these states. */
  initial?: { dialog?: 'delete' | 'leave'; renaming?: boolean; inviteEmail?: string; deleteTyped?: string };
  onRetry?: () => void;
  onRename: (name: string) => void;
  onLeave: () => void;
  onDelete: () => void;
  onRole: (person: TeamPerson, role: Exclude<TeamRole, 'owner'>) => void;
  onRemove: (person: TeamPerson) => void;
  onInvite: (email: string, role: Exclude<TeamRole, 'owner'>) => void;
  onCancelInvite: (invite: TeamInvite) => void;
}

const SECTIONS: readonly TeamSection[] = ['overview', 'members', 'invitations'];

function sectionLabel(section: TeamSection): string {
  switch (section) {
    case 'overview':
      return t('webDashboard.team.section.overview', 'Overview');
    case 'members':
      return t('webDashboard.team.section.members', 'Members');
    case 'invitations':
      return t('webDashboard.team.section.invitations', 'Invitations');
  }
}

function roleLabel(role: TeamRole): string {
  switch (role) {
    case 'owner':
      return t('webDashboard.team.role.owner', 'Owner');
    case 'admin':
      return t('webDashboard.team.role.admin', 'Admin');
    case 'member':
      return t('webDashboard.team.role.member', 'Member');
  }
}

const initials = (name: string) =>
  name
    .split(/\s+/u)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');

/** The Team pages at /organization, /organization/members and /organization/invitations. Data lives in the container. */
export function TeamView(props: TeamViewProps) {
  const t = useT();
  const [filter, setFilter] = useState<{ userId: string; hostId: string }>();
  const selected = props.activity?.find((row) => row.hostId === filter?.hostId);
  const member = filter ? props.people.find((entry) => entry.userId === filter.userId) : undefined;
  const canEdit = props.role === 'owner' || props.role === 'admin';
  if (props.status === 'ready' && props.section === 'members' && selected && member?.userId) {
    const sessions = teammateSessions(selected, member.userId);
    return (
      <SettingsPage>
        <Button variant="outline" onClick={() => setFilter(undefined)}>
          {t('webDashboard.team.backToRoster', 'Back to roster')}
        </Button>
        <SettingsSectionTitle>
          {selected.name} · {member.name}
        </SettingsSectionTitle>
        {sessions.length === 0 ? (
          <SettingsNote>
            {selected.kind === 'node'
              ? t('webDashboard.team.noShared', 'No shared sessions')
              : t('webDashboard.team.noActive', 'No active sessions')}
          </SettingsNote>
        ) : null}
        {sessions.map(({ id, name }) => (
          <Button key={id} variant="outline" onClick={() => props.onOpenSession?.(id, name)}>
            {name}
          </Button>
        ))}
      </SettingsPage>
    );
  }
  const count = props.people.length;
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-8 py-8">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.team.title', 'Team')}</SettingsTitle>
        <SettingsDescription>
          {props.status === 'ready'
            ? count === 1
              ? t('webDashboard.team.summaryOne', '{name} · {count} person', { name: props.name, count })
              : t('webDashboard.team.summaryMany', '{name} · {count} people', { name: props.name, count })
            : props.name}
        </SettingsDescription>
      </SettingsHeader>
      <nav aria-label={t('webDashboard.team.title', 'Team')} className="flex gap-1 border-b border-po-border">
        {SECTIONS.map((section) => (
          <NavTab
            key={section}
            href={props.href(section)}
            active={section === props.section}
            aria-current={section === props.section ? 'page' : undefined}
            onClick={(event) => openSection(event, props, section)}
          >
            {sectionLabel(section)}
          </NavTab>
        ))}
      </nav>
      {props.notice ? (
        <p role="status" className="text-sm text-po-green">
          {props.notice}
        </p>
      ) : null}
      {props.error ? (
        <p role="alert" className="text-sm text-po-red">
          {props.error}
        </p>
      ) : null}
      {props.status === 'loading' ? (
        <SettingsNote role="status">{t('webDashboard.team.loading', 'Loading your team…')}</SettingsNote>
      ) : props.status === 'error' ? (
        <SettingsNote>
          <Button variant="outline" onClick={props.onRetry}>
            {t('webDashboard.common.tryAgain', 'Try again')}
          </Button>
        </SettingsNote>
      ) : props.section === 'overview' ? (
        <Overview {...props} canEdit={canEdit} />
      ) : props.section === 'members' ? (
        <Members {...props} canEdit={canEdit} setFilter={setFilter} />
      ) : (
        <Invitations {...props} canEdit={canEdit} />
      )}
    </div>
  );
}

function Overview(props: TeamViewProps & { canEdit: boolean }) {
  const t = useT();
  const [renaming, setRenaming] = useState(props.initial?.renaming ?? false);
  const [draft, setDraft] = useState(props.name);
  const [dialog, setDialog] = useState(props.initial?.dialog);
  const [typed, setTyped] = useState(props.initial?.deleteTyped ?? '');
  const invalid = !draft.trim() || Array.from(draft.trim()).length > 64;
  const owner = props.role === 'owner';
  return (
    <SettingsPage>
      <SettingsSection>
        <SettingsCard>
          {renaming ? (
            <div className="flex flex-col gap-3 p-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="team-name">{t('webDashboard.team.name', 'Team name')}</Label>
                <Input
                  id="team-name"
                  value={draft}
                  maxLength={64}
                  aria-invalid={invalid}
                  disabled={props.pending}
                  onChange={(event) => setDraft(event.target.value)}
                />
              </div>
              <div className="flex gap-2">
                <Button
                  variant="primary"
                  disabled={invalid || props.pending}
                  onClick={() => {
                    props.onRename(draft.trim());
                    setRenaming(false);
                  }}
                >
                  {t('webDashboard.team.saveName', 'Save name')}
                </Button>
                <Button variant="ghost" disabled={props.pending} onClick={() => setRenaming(false)}>
                  {t('webDashboard.common.cancel', 'Cancel')}
                </Button>
              </div>
            </div>
          ) : (
            <SettingsRow>
              <SettingsRowText>
                <SettingsRowTitle>{t('webDashboard.team.name', 'Team name')}</SettingsRowTitle>
                <SettingsRowDescription className="first-letter:normal-case">{props.name}</SettingsRowDescription>
              </SettingsRowText>
              {props.canEdit ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={props.pending}
                  onClick={() => {
                    setDraft(props.name);
                    setRenaming(true);
                  }}
                >
                  {t('webDashboard.presets.rename', 'Rename')}
                </Button>
              ) : null}
            </SettingsRow>
          )}
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>{t('webDashboard.team.yourRole', 'Your role')}</SettingsRowTitle>
              <SettingsRowDescription>{roleLabel(props.role)}</SettingsRowDescription>
            </SettingsRowText>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection>
        <SettingsSectionTitle>
          {owner ? t('webDashboard.team.delete', 'Delete team') : t('webDashboard.team.leave', 'Leave team')}
        </SettingsSectionTitle>
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowDescription>
                {owner
                  ? t(
                      'webDashboard.team.deleteNote',
                      'Everyone loses access, and its sessions, files and calendar are deleted.',
                    )
                  : t('webDashboard.team.leaveNote', "You lose access to {name}'s sessions and files.", {
                      name: props.name,
                    })}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button
              variant="danger-outline"
              size="sm"
              disabled={props.pending}
              onClick={() => setDialog(owner ? 'delete' : 'leave')}
            >
              {owner ? t('webDashboard.team.delete', 'Delete team') : t('webDashboard.team.leave', 'Leave team')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <Dialog open={dialog === 'delete'} onOpenChange={(open) => setDialog(open ? 'delete' : undefined)}>
        <DialogContent width="md">
          <DialogHeader>
            <DialogTitle>{t('webDashboard.team.deleteTitle', 'Delete {name}?', { name: props.name })}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t(
                'webDashboard.team.deleteBody',
                'Everyone loses access. Its sessions, files and calendar are deleted. This cannot be undone.',
              )}
            </DialogDescription>
            <div className="flex flex-col gap-2">
              <Label htmlFor="delete-confirm">
                {t('webDashboard.team.typeToConfirm', 'Type {name} to confirm', { name: props.name })}
              </Label>
              <Input
                id="delete-confirm"
                value={typed}
                autoComplete="off"
                onChange={(event) => setTyped(event.target.value)}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDialog(undefined)}>
                {t('webDashboard.team.keep', 'Keep team')}
              </Button>
              <Button variant="danger" disabled={typed !== props.name || props.pending} onClick={props.onDelete}>
                {t('webDashboard.team.delete', 'Delete team')}
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
      <Dialog open={dialog === 'leave'} onOpenChange={(open) => setDialog(open ? 'leave' : undefined)}>
        <DialogContent width="md">
          <DialogHeader>
            <DialogTitle>{t('webDashboard.team.leaveTitle', 'Leave {name}?', { name: props.name })}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t(
                'webDashboard.team.leaveBody',
                'You lose access to its sessions and files. An owner or admin can invite you again.',
              )}
            </DialogDescription>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDialog(undefined)}>
                {t('webDashboard.team.stay', 'Stay')}
              </Button>
              <Button variant="danger" disabled={props.pending} onClick={props.onLeave}>
                {t('webDashboard.team.leave', 'Leave team')}
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </SettingsPage>
  );
}

function Members(
  props: TeamViewProps & { canEdit: boolean; setFilter: (filter: { userId: string; hostId: string }) => void },
) {
  const t = useT();
  return (
    <SettingsPage>
      <SettingsSection>
        <div className="flex items-center justify-between gap-3">
          <SettingsSectionTitle>{t('webDashboard.team.people', 'People')}</SettingsSectionTitle>
          {props.canEdit ? (
            <Button asChild variant="primary" size="sm">
              <a href={props.href('invitations')} onClick={(event) => openSection(event, props, 'invitations')}>
                {t('webDashboard.team.inviteSomeone', 'Invite someone')}
              </a>
            </Button>
          ) : null}
        </div>
        {props.canEdit ? null : (
          <SettingsNote>
            {t('webDashboard.team.onlyAdmins', 'Only owners and admins can invite or change people.')}
          </SettingsNote>
        )}
        <SettingsCard>
          {props.people.map((person) => {
            // Owners stay as they are here: no one changes or removes an owner, and no one acts on themselves.
            const editable = props.canEdit && !person.you && person.role !== 'owner';
            return (
              <SettingsRow key={person.id}>
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <Avatar>
                    <AvatarFallback>{initials(person.name)}</AvatarFallback>
                  </Avatar>
                  <SettingsRowText>
                    <SettingsRowTitle className="first-letter:normal-case">{person.name}</SettingsRowTitle>
                    <SettingsRowDescription className="first-letter:normal-case">
                      {person.title ? person.title + ' · ' : ''}
                      {person.email}
                    </SettingsRowDescription>
                    {props.activity?.map((row) => {
                      const userId = person.userId;
                      if (!userId) return null;
                      const count = teammateSessions(row, userId).length;
                      return (
                        <Button
                          key={row.hostId}
                          variant="outline"
                          className="min-h-11"
                          onClick={() => props.setFilter({ userId, hostId: row.hostId })}
                        >
                          {row.kind === 'cloud'
                            ? t('webDashboard.team.hostActive', '{host}: {count} active', { host: row.name, count })
                            : t('webDashboard.team.hostShared', '{host}: {count} shared', { host: row.name, count })}
                        </Button>
                      );
                    })}
                  </SettingsRowText>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="text-sm text-po-dim">
                    {roleLabel(person.role)}
                    {person.you ? t('webDashboard.team.youSuffix', ' · you') : ''}
                  </span>
                  {editable ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          aria-label={t('webDashboard.team.actionsFor', 'Actions for {name}', { name: person.name })}
                          disabled={props.pending}
                        >
                          •••
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onSelect={() => props.onRole(person, person.role === 'admin' ? 'member' : 'admin')}
                        >
                          {person.role === 'admin'
                            ? t('webDashboard.team.makeMember', 'Make member')
                            : t('webDashboard.team.makeAdmin', 'Make admin')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onSelect={() => props.onRemove(person)}>
                          {t('webDashboard.team.remove', 'Remove from team')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              </SettingsRow>
            );
          })}
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}

function Invitations(props: TeamViewProps & { canEdit: boolean }) {
  const t = useT();
  const [email, setEmail] = useState(props.initial?.inviteEmail ?? '');
  const [role, setRole] = useState<Exclude<TeamRole, 'owner'>>('member');
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email.trim());
  return (
    <SettingsPage>
      {props.canEdit ? (
        <SettingsSection>
          <SettingsSectionTitle>{t('webDashboard.team.inviteSomeone', 'Invite someone')}</SettingsSectionTitle>
          <SettingsCard>
            <form
              className="flex flex-col gap-3 p-4 sm:flex-row sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                if (!valid) return;
                props.onInvite(email.trim(), role);
                setEmail('');
              }}
            >
              <div className="flex flex-1 flex-col gap-2">
                <Label htmlFor="invite-email">{t('webDashboard.team.email', 'Email')}</Label>
                <Input
                  id="invite-email"
                  type="email"
                  autoComplete="off"
                  value={email}
                  disabled={props.pending}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="invite-role">{t('webDashboard.team.role', 'Role')}</Label>
                <Select value={role} onValueChange={(value) => setRole(value as Exclude<TeamRole, 'owner'>)}>
                  <SelectTrigger id="invite-role" className="sm:w-32">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="member">{roleLabel('member')}</SelectItem>
                    <SelectItem value="admin">{roleLabel('admin')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button type="submit" variant="primary" disabled={!valid || props.pending}>
                {t('webDashboard.team.sendInvitation', 'Send invitation')}
              </Button>
            </form>
          </SettingsCard>
          <SettingsNote>
            {t('webDashboard.team.inviteNote', 'They get an email link that expires in 7 days.')}
          </SettingsNote>
        </SettingsSection>
      ) : null}
      <SettingsSection>
        <SettingsSectionTitle>{t('webDashboard.team.pending', 'Pending invitations')}</SettingsSectionTitle>
        {props.invites.length === 0 ? (
          <SettingsNote>{t('webDashboard.team.noInvitations', 'No invitations are waiting.')}</SettingsNote>
        ) : (
          <SettingsCard>
            {props.invites.map((invite) => (
              <SettingsRow key={invite.id}>
                <SettingsRowText>
                  <SettingsRowTitle className="first-letter:normal-case">{invite.email}</SettingsRowTitle>
                  <SettingsRowDescription>
                    {t('webDashboard.team.inviteExpires', '{role} · expires {date}', {
                      role: roleLabel(invite.role),
                      date: invite.expires,
                    })}
                  </SettingsRowDescription>
                </SettingsRowText>
                {props.canEdit ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={props.pending}
                    onClick={() => props.onCancelInvite(invite)}
                  >
                    {t('webDashboard.team.cancelInvitation', 'Cancel invitation')}
                  </Button>
                ) : null}
              </SettingsRow>
            ))}
          </SettingsCard>
        )}
      </SettingsSection>
    </SettingsPage>
  );
}

/** Opens a section through the container on a plain click; a modified click follows the link. */
function openSection(event: MouseEvent<HTMLAnchorElement>, props: TeamViewProps, section: TeamSection): void {
  if (!props.onSection || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  props.onSection(section);
}
