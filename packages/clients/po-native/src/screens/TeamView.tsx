import { useT } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  fontOf,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { teammateSessions, type TeamHostActivity } from '@agimon-ai/po-web-dashboard/core';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { FieldRow } from './SettingsFields';
import { ErrorLine, Group, Row, SectionPage } from './SettingsScreen';

export type TeamRole = 'owner' | 'admin' | 'member';
type InviteRole = Exclude<TeamRole, 'owner'>;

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
  role: InviteRole;
  /** Already formatted for the reader, such as "21 Nov". */
  expires: string;
}

type TeamSheet = 'invite' | 'rename' | 'delete' | 'leave';

export interface TeamViewProps {
  activity?: readonly TeamHostActivity[];
  onOpenSession?: (id: string, name: string) => void;
  name: string;
  role: TeamRole;
  people: readonly TeamPerson[];
  invites: readonly TeamInvite[];
  status: 'loading' | 'ready' | 'error';
  pending?: boolean;
  error?: string;
  /** A quiet confirmation of the last change. */
  notice?: string;
  /** Opens a sheet at first render; stories pin these states. */
  initial?: { sheet?: TeamSheet; inviteEmail?: string; deleteTyped?: string };
  onRetry: () => void;
  onRename: (name: string) => void;
  onLeave: () => void;
  onDelete: () => void;
  onRole: (person: TeamPerson, role: InviteRole) => void;
  onRemove: (person: TeamPerson) => void;
  onInvite: (email: string, role: InviteRole) => void;
  onCancelInvite: (invite: TeamInvite) => void;
}

type Translate = ReturnType<typeof useT>;

const ROLE_LABEL: Record<TeamRole, (t: Translate) => string> = {
  owner: (t) => t('native.team.role.owner', 'Owner'),
  admin: (t) => t('native.team.role.admin', 'Admin'),
  member: (t) => t('native.team.role.member', 'Member'),
};
const ROLES = ['member', 'admin'] as const;

/** Settings › Team on the phone: the stack header names the screen, so the body carries no title. */
export function TeamView(p: TeamViewProps) {
  const t = useT();
  const [filter, setFilter] = useState<{ userId: string; hostId: string }>();
  const selected = p.activity?.find((row) => row.hostId === filter?.hostId);
  const member = filter ? p.people.find((entry) => entry.userId === filter.userId) : undefined;
  const canEdit = p.role === 'owner' || p.role === 'admin';
  const owner = p.role === 'owner';
  const [sheet, setSheet] = useState<TeamSheet | undefined>(p.initial?.sheet);
  const [draft, setDraft] = useState(p.name);
  const [email, setEmail] = useState(p.initial?.inviteEmail ?? '');
  const [role, setRole] = useState<InviteRole>('member');
  const [typed, setTyped] = useState(p.initial?.deleteTyped ?? '');
  const nameInvalid = !draft.trim() || Array.from(draft.trim()).length > 64;
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email.trim());
  const close = () => {
    if (!p.pending) setSheet(undefined);
  };
  if (p.status !== 'ready')
    return (
      <SectionPage>
        <Group label={t('native.settings.team', 'Team')}>
          <Row
            title={
              p.status === 'loading'
                ? t('native.team.loading', 'Loading your team…')
                : t('native.team.loadFailed', 'Po could not load your team.')
            }
            last
          />
        </Group>
        <ErrorLine>{p.error}</ErrorLine>
        {p.status === 'error' ? (
          <Button variant="outline" onPress={p.onRetry}>
            {t('native.common.tryAgain', 'Try again')}
          </Button>
        ) : null}
      </SectionPage>
    );
  if (selected && member?.userId) {
    const sessions = teammateSessions(selected, member.userId);
    return (
      <SectionPage>
        <Button variant="outline" onPress={() => setFilter(undefined)}>
          {t('native.team.backToRoster', 'Back to roster')}
        </Button>
        <Text style={styles.role}>
          {selected.name} · {member.name}
        </Text>
        {sessions.length === 0 ? (
          <Text style={styles.notice}>
            {selected.kind === 'node'
              ? t('native.team.noShared', 'No shared sessions')
              : t('native.team.noActive', 'No active sessions')}
          </Text>
        ) : null}
        {sessions.map(({ id, name }) => (
          <Button key={id} variant="outline" onPress={() => p.onOpenSession?.(id, name)}>
            {name}
          </Button>
        ))}
      </SectionPage>
    );
  }
  return (
    <SectionPage>
      {p.notice ? (
        <Text accessibilityLiveRegion="polite" style={styles.notice}>
          {p.notice}
        </Text>
      ) : null}
      <ErrorLine>{p.error}</ErrorLine>
      <Group label={t('native.settings.team', 'Team')}>
        <Row
          title={p.name}
          description={t('native.team.yourRole', 'Your role: {role}', { role: ROLE_LABEL[p.role](t) })}
          last
        >
          {canEdit ? (
            <Button
              variant="outline"
              size="sm"
              disabled={p.pending}
              onPress={() => {
                setDraft(p.name);
                setSheet('rename');
              }}
            >
              {t('native.team.rename', 'Rename')}
            </Button>
          ) : null}
        </Row>
      </Group>
      {canEdit ? (
        <Button variant="primary" size="lg" disabled={p.pending} onPress={() => setSheet('invite')}>
          {t('native.team.invite', 'Invite someone')}
        </Button>
      ) : null}
      <Group
        label={t('native.team.people', 'People')}
        hint={canEdit ? undefined : t('native.team.people.hint', 'Only owners and admins can invite or change people.')}
      >
        {p.people.map((person, index) => {
          const editable = canEdit && !person.you && person.role !== 'owner';
          return (
            <View key={person.id}>
              <Row
                title={person.name}
                description={person.title ? person.title + ' · ' + person.email : person.email}
                leading={<AgentAvatar name={person.name} seed={person.email} size="sm" />}
                last={index === p.people.length - 1}
              >
                <Text style={styles.role}>
                  {person.you
                    ? t('native.team.roleYou', '{role} · you', { role: ROLE_LABEL[person.role](t) })
                    : ROLE_LABEL[person.role](t)}
                </Text>
                {editable ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      variant="ghost"
                      accessibilityLabel={t('native.team.actionsFor', 'Actions for {name}', { name: person.name })}
                    >
                      •••
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuItem onSelect={() => p.onRole(person, person.role === 'admin' ? 'member' : 'admin')}>
                        {person.role === 'admin'
                          ? t('native.team.makeMember', 'Make member')
                          : t('native.team.makeAdmin', 'Make admin')}
                      </DropdownMenuItem>
                      <DropdownMenuItem variant="destructive" onSelect={() => p.onRemove(person)}>
                        {t('native.team.remove', 'Remove from team')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </Row>
              {p.activity?.map((row) => {
                const userId = person.userId;
                if (!userId) return null;
                const count = teammateSessions(row, userId).length;
                return (
                  <Button
                    key={row.hostId}
                    variant="outline"
                    size="lg"
                    onPress={() => setFilter({ userId, hostId: row.hostId })}
                  >
                    {row.kind === 'cloud'
                      ? t('native.team.hostActive', '{host}: {count} active', { host: row.name, count })
                      : t('native.team.hostShared', '{host}: {count} shared', { host: row.name, count })}
                  </Button>
                );
              })}
            </View>
          );
        })}
      </Group>
      {p.invites.length > 0 ? (
        <Group label={t('native.team.pendingInvites', 'Pending invitations')}>
          {p.invites.map((invite, index) => (
            <Row
              key={invite.id}
              title={invite.email}
              description={t('native.team.inviteExpires', '{role} · expires {date}', {
                role: ROLE_LABEL[invite.role](t),
                date: invite.expires,
              })}
              last={index === p.invites.length - 1}
            >
              {canEdit ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    variant="ghost"
                    accessibilityLabel={t('native.team.actionsFor', 'Actions for {name}', { name: invite.email })}
                  >
                    •••
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem variant="destructive" onSelect={() => p.onCancelInvite(invite)}>
                      {t('native.team.cancelInvite', 'Cancel invitation')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </Row>
          ))}
        </Group>
      ) : null}
      <View style={styles.danger}>
        <Button variant="danger-outline" disabled={p.pending} onPress={() => setSheet(owner ? 'delete' : 'leave')}>
          {owner ? t('native.team.delete', 'Delete team') : t('native.team.leave', 'Leave team')}
        </Button>
        <Text style={styles.hint}>
          {owner
            ? t('native.team.delete.hint', 'Everyone loses access, and its sessions, files and calendar are deleted.')
            : t('native.team.leave.hint', "You lose access to {name}'s sessions and files.", { name: p.name })}
        </Text>
      </View>
      <Sheet open={sheet === 'invite'} onOpenChange={(open) => (open ? setSheet('invite') : close())}>
        <SheetContent keep>
          <SheetHeader>
            <SheetTitle>{t('native.team.invite', 'Invite someone')}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <FieldRow
              title={t('native.account.email', 'Email')}
              value={email}
              // no-untranslated-jsx: ignore - Example email address
              placeholder="name@example.com"
              onChangeText={setEmail}
              last
            />
            <View style={styles.actions}>
              <SegmentedControl
                accessibilityLabel={t('native.team.role', 'Role')}
                options={ROLES.map((value) => ({ value, label: ROLE_LABEL[value](t) }))}
                value={role}
                onValueChange={(value) => setRole(value as InviteRole)}
              />
              <SheetDescription>
                {t('native.team.invite.description', 'They get an email link that expires in 7 days.')}
              </SheetDescription>
              <Button
                variant="primary"
                disabled={!emailValid || p.pending}
                onPress={() => {
                  p.onInvite(email.trim(), role);
                  setEmail('');
                  setSheet(undefined);
                }}
              >
                {t('native.team.sendInvite', 'Send invitation')}
              </Button>
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
      <Sheet open={sheet === 'rename'} onOpenChange={(open) => (open ? setSheet('rename') : close())}>
        <SheetContent keep>
          <SheetHeader>
            <SheetTitle>{t('native.team.renameTitle', 'Rename team')}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <FieldRow title={t('native.team.name', 'Team name')} value={draft} onChangeText={setDraft} last />
            <View style={styles.actions}>
              <Button
                variant="primary"
                disabled={nameInvalid || p.pending}
                onPress={() => {
                  p.onRename(draft.trim());
                  setSheet(undefined);
                }}
              >
                {t('native.team.saveName', 'Save name')}
              </Button>
              <Button variant="ghost" disabled={p.pending} onPress={close}>
                {t('native.common.cancel', 'Cancel')}
              </Button>
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
      <Sheet open={sheet === 'delete'} onOpenChange={(open) => (open ? setSheet('delete') : close())}>
        <SheetContent keep>
          <SheetHeader>
            <SheetTitle>{t('native.team.deleteTitle', 'Delete {name}?', { name: p.name })}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <SheetDescription>
              {t(
                'native.team.delete.description',
                'Everyone loses access. Its sessions, files and calendar are deleted. This cannot be undone.',
              )}
            </SheetDescription>
            <FieldRow
              title={t('native.team.delete.confirm', 'Type {name} to confirm', { name: p.name })}
              value={typed}
              onChangeText={setTyped}
              last
            />
            <View style={styles.actions}>
              <Button variant="danger" disabled={typed !== p.name || p.pending} onPress={p.onDelete}>
                {t('native.team.delete', 'Delete team')}
              </Button>
              <Button variant="ghost" disabled={p.pending} onPress={close}>
                {t('native.team.keep', 'Keep team')}
              </Button>
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
      <Sheet open={sheet === 'leave'} onOpenChange={(open) => (open ? setSheet('leave') : close())}>
        <SheetContent keep>
          <SheetHeader>
            <SheetTitle>{t('native.team.leaveTitle', 'Leave {name}?', { name: p.name })}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <SheetDescription>
              {t(
                'native.team.leave.description',
                'You lose access to its sessions and files. An owner or admin can invite you again.',
              )}
            </SheetDescription>
            <View style={styles.actions}>
              <Button variant="danger" disabled={p.pending} onPress={p.onLeave}>
                {t('native.team.leave', 'Leave team')}
              </Button>
              <Button variant="ghost" disabled={p.pending} onPress={close}>
                {t('native.team.stay', 'Stay')}
              </Button>
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
    </SectionPage>
  );
}

const styles = StyleSheet.create((theme) => ({
  actions: { padding: 16, gap: 12 },
  danger: { gap: 8 },
  role: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm },
  hint: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm },
  notice: { color: theme.colors.green, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm },
}));
