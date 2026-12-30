import { t, useT } from '@agimon-ai/po-core/native';
import type { HostedBootstrap } from '@agimon-ai/po-identity/phone';
import { Button, Input } from '@agimon-ai/po-native-components';
import { useState } from 'react';

import { Group, NavRow, Row, SectionPage } from './SettingsScreen';

function roleName(role: string) {
  switch (role) {
    case 'member':
      return t('native.shared.member', 'Member');
    case 'owner':
      return t('native.shared.owner', 'Owner');
    case 'admin':
      return t('native.shared.admin', 'Administrator');
    default:
      return role;
  }
}

export function StartScreen({ onAction }: { onAction: (action: string) => void }) {
  const t = useT();
  const [lan, showLan] = useState(false);
  return (
    <SectionPage lede={t('native.shared.start', 'Where to start')}>
      <Group label="Po Cloud" hint={t('native.shared.cloudHint', 'Use your team workspace and linked computers.')}>
        <NavRow title={t('native.shared.signIn', 'Sign in to Po Cloud')} onPress={() => onAction('cloud-sign-in')} />
        <NavRow title={t('native.shared.another', 'Use another server')} onPress={() => onAction('methods')} last />
      </Group>
      <Group
        label={t('native.shared.direct', 'Direct connection')}
        hint={t('native.shared.directHint', 'No account or team required.')}
      >
        <NavRow title={t('native.shared.scan', 'Scan a QR code')} onPress={() => onAction('scan')} />
        <NavRow title={t('native.shared.wifi', 'Find a computer on Wi-Fi')} onPress={() => showLan(true)} last />
      </Group>
      {lan ? (
        <>
          <Row
            title={t(
              'native.shared.lanHint',
              'Open Po on a computer on the same Wi-Fi network, then scan its pairing QR code or paste its link.',
            )}
            last
          />
          <Button onPress={() => onAction('scan')}>{t('native.shared.scan', 'Scan a QR code')}</Button>
        </>
      ) : null}
    </SectionPage>
  );
}

export function TeamScreen({
  session,
  name,
  busy,
  error,
  onName,
  onAction,
  onInvite,
}: {
  session: NonNullable<HostedBootstrap['session']>;
  name: string;
  busy: boolean;
  error?: string;
  onName: (name: string) => void;
  onAction: (action: string) => void;
  onInvite: () => void;
}) {
  const t = useT();
  const field = t('native.shared.name', 'Team name');
  return (
    <SectionPage
      lede={
        session.orgs.length ? t('native.shared.chooseTeam', 'Choose a team') : t('native.shared.noTeam', 'No team yet')
      }
    >
      {session.orgs.length ? (
        <Group label={session.email}>
          {session.orgs.map((team, index) => (
            <NavRow
              key={team.org}
              title={team.name}
              value={roleName(team.role)}
              onPress={() => {
                if (!busy) onAction('team:' + team.org);
              }}
              last={index === session.orgs.length - 1}
            />
          ))}
        </Group>
      ) : (
        <>
          <Group
            label={t('native.shared.signed', 'Signed in')}
            hint={t('native.shared.invited', 'Already invited? Open the invitation instead of creating a new team.')}
          >
            <Row title={session.email} last />
          </Group>
          <Input accessibilityLabel={field} placeholder={field} value={name} onChangeText={onName} />
          <Button size="lg" disabled={busy || !name.trim()} onPress={() => onAction('create-team')}>
            {t('native.shared.create', 'Create team')}
          </Button>
          <Button size="lg" variant="ghost" disabled={busy} onPress={onInvite}>
            {t('native.shared.openInvite', 'Open team invitation')}
          </Button>
        </>
      )}
      {error ? <Row title={error} last /> : null}
    </SectionPage>
  );
}

export function InvitationView({
  preview,
  busy,
  onDone,
  act,
  onRetry,
}: {
  preview?:
    | { status: 'pending'; team: string; email: string; role: string }
    | { status: 'switch-account' | 'unavailable' | 'sign-in' | 'expired' | 'used' };
  busy: boolean;
  onDone?: () => void;
  act: (action: 'accept' | 'decline' | 'switch') => void;
  onRetry: () => void;
}) {
  const t = useT();
  const label = t('native.shared.invite', 'Team invitation');
  if (!preview)
    return (
      <SectionPage lede={label}>
        <Row title={t('native.shared.checking', 'Checking invitation…')} last />
      </SectionPage>
    );
  if (preview.status === 'expired' || preview.status === 'used')
    return (
      <SectionPage lede={t('native.shared.expired', 'Invitation expired')}>
        <Group label={label}>
          <Row title={t('native.shared.newInvite', 'Ask the team owner for a new invitation.')} last />
          {onDone ? (
            <Button variant="ghost" onPress={onDone}>
              {t('native.common.back', 'Back')}
            </Button>
          ) : null}
        </Group>
      </SectionPage>
    );
  if (preview.status === 'unavailable')
    return (
      <SectionPage lede={t('native.shared.unavailable', 'Could not confirm invitation status.')}>
        <Button onPress={onRetry}>{t('native.shared.retry', 'Check again')}</Button>
      </SectionPage>
    );
  return (
    <SectionPage
      lede={
        preview.status === 'pending'
          ? t('native.shared.join', 'Join {team}?', { team: preview.team })
          : t('native.shared.wrong', 'Sign in with the email that received this invitation.')
      }
    >
      {preview.status === 'pending' ? (
        <>
          <Group
            label={label}
            hint={t(
              'native.shared.audience',
              'Joining gives you access to sessions shared with the entire team. It does not link your computer.',
            )}
          >
            <Row title={preview.email} description={roleName(preview.role)} last />
          </Group>
          <Button size="lg" disabled={busy} onPress={() => act('accept')}>
            {t('native.shared.accept', 'Accept invitation')}
          </Button>
          <Button variant="ghost" size="lg" disabled={busy} onPress={() => act('decline')}>
            {t('native.shared.decline', 'Decline')}
          </Button>
        </>
      ) : null}
      <Button variant="ghost" size="lg" disabled={busy} onPress={() => act('switch')}>
        {t('native.shared.switch', 'Switch account')}
      </Button>
    </SectionPage>
  );
}

export function InvitationEntry({ onOpen, onCancel }: { onCancel: () => void; onOpen: (link: string) => void }) {
  const t = useT();
  const [link, setLink] = useState('');
  const label = t('native.shared.link', 'Team invitation link');
  return (
    <SectionPage lede={label}>
      <Input accessibilityLabel={label} placeholder={label} value={link} onChangeText={setLink} />
      <Button size="lg" disabled={!link.trim()} onPress={() => onOpen(link.trim())}>
        {t('native.shared.openInvite', 'Open team invitation')}
      </Button>
      <Button variant="ghost" onPress={onCancel}>
        {t('native.common.cancel', 'Cancel')}
      </Button>
    </SectionPage>
  );
}
