import { useT } from '@agimon-ai/po-core/web';
import { Avatar, AvatarImage, AvatarFallback, Button, Input } from '@agimon-ai/po-web-components';
import { useState, type ReactNode } from 'react';

export interface TeamChoice {
  org: string;
  name: string;
  role?: string;
}
export type Access = 'unlinked' | 'off' | 'on' | 'unknown';
export interface AccountSnapshot {
  name: string;
  email: string;
  team: TeamChoice;
  teams: readonly TeamChoice[];
  access: Access;
  count: number;
}

function Decision({ title, children, welcome = false }: { title: string; children: ReactNode; welcome?: boolean }) {
  return (
    <div className="grid min-h-full place-items-center p-4">
      <section
        role="dialog"
        aria-label={title}
        className="flex w-full max-w-md flex-col gap-4 rounded-xl border border-po-border bg-po-panel p-6"
      >
        <h1 className="flex items-center gap-3 text-xl font-semibold text-po-hi">
          {welcome && <img src="/icon-512.png" alt="" width={44} height={44} className="size-11 rounded-xl" />}
          {title}
        </h1>
        {children}
      </section>
    </div>
  );
}

type StartProps =
  | { step: 'welcome'; local: () => void; signIn: () => void }
  | { step: 'create'; email: string; create: (name: string) => void; openInvitation: () => void; initial?: string }
  | { step: 'choose'; name: string; email: string; teams: readonly TeamChoice[]; choose: (org: string) => void }
  | { step: 'expired' | 'used' }
  | {
      step: 'ready' | 'wrong';
      team: string;
      email: string;
      role: string;
      current: string;
      switchAccount: () => void;
      accept: () => void;
      decline: () => void;
    };

export function AccountStart(props: StartProps & { busy?: boolean; error?: string }) {
  const t = useT();
  const [name, setName] = useState(props.step === 'create' ? (props.initial ?? '') : '');
  const error = props.error ? <p role="alert">{props.error}</p> : null;
  switch (props.step) {
    case 'welcome':
      return (
        <Decision welcome title={t('webDashboard.journey.welcome', 'Welcome to Po')}>
          <p>
            {t(
              'webDashboard.journey.localIntro',
              'Set up your assistant on this Mac without an account or team. Your sessions stay here.',
            )}
          </p>
          <Button variant="primary" size="lg" onClick={props.local}>
            {t('webDashboard.journey.local', 'Stay local')}
          </Button>
          <Button variant="outline" size="lg" onClick={props.signIn}>
            {t('webDashboard.journey.signIn', 'Sign in to Po Cloud')}
          </Button>
          <p>
            {t(
              'webDashboard.journey.cloudIntro',
              'Signing in lets you create or join a team. Remote access stays off.',
            )}
          </p>
        </Decision>
      );
    case 'create':
      return (
        <Decision title={t('webDashboard.journey.setup', 'Set up your first team')}>
          <p>
            {t(
              'webDashboard.journey.first',
              'Signed in as {email}. If someone invited you, open their invitation instead of creating a team.',
              { email: props.email },
            )}
          </p>
          <label className="flex flex-col gap-2">
            {t('webDashboard.journey.name', 'Team name')}
            <Input value={name} disabled={props.busy} onChange={(event) => setName(event.target.value)} />
          </label>
          {error}
          <Button variant="primary" disabled={props.busy || !name.trim()} onClick={() => props.create(name.trim())}>
            {t('webDashboard.journey.create', 'Create team')}
          </Button>
          <Button variant="outline" disabled={props.busy} onClick={props.openInvitation}>
            {t('webDashboard.journey.open', 'Open team invitation')}
          </Button>
        </Decision>
      );
    case 'choose':
      return (
        <Decision title={t('webDashboard.journey.choose', 'Choose a team')}>
          <p>
            {props.name} · {props.email}
          </p>
          <p>{t('webDashboard.journey.opening', 'Opening a team won’t share this Mac.')}</p>
          {error}
          {props.teams.map((team) => (
            <Button
              variant="outline"
              size="lg"
              disabled={props.busy}
              key={team.org}
              onClick={() => props.choose(team.org)}
            >
              {team.name}
              {team.role ? ' · ' + team.role : ''}
            </Button>
          ))}
        </Decision>
      );
    case 'expired':
    case 'used':
      return (
        <Decision title={t('webDashboard.journey.unavailable', 'Invitation unavailable')}>
          <p>
            {props.step === 'expired'
              ? t(
                  'webDashboard.journey.expired',
                  'This invitation has expired. Ask the team owner for a new invitation.',
                )
              : t(
                  'webDashboard.journey.used',
                  'This invitation has already been used. Ask the team owner for a new invitation.',
                )}
          </p>
        </Decision>
      );
    case 'wrong':
    case 'ready':
      return (
        <Decision title={t('webDashboard.journey.join', 'Join {team}?', { team: props.team })}>
          <p>
            {t('webDashboard.journey.invited', 'Invited as {email} · {role}', { email: props.email, role: props.role })}
          </p>
          <p>
            {t(
              'webDashboard.journey.shares',
              'You’ll see sessions shared with everyone in {team}, including future shares. Joining won’t share your own sessions.',
              { team: props.team },
            )}
          </p>
          {error}
          {props.step === 'wrong' ? (
            <>
              <p>
                {t('webDashboard.journey.wrong', 'Signed in as {email}. Switch to the invited account to respond.', {
                  email: props.current,
                })}
              </p>
              <Button variant="primary" disabled={props.busy} onClick={props.switchAccount}>
                {t('webDashboard.journey.switchAccount', 'Switch account')}
              </Button>
            </>
          ) : (
            <>
              <Button variant="primary" disabled={props.busy} onClick={props.accept}>
                {t('webDashboard.journey.accept', 'Accept')}
              </Button>
              <Button variant="outline" disabled={props.busy} onClick={props.decline}>
                {t('webDashboard.journey.decline', 'Decline')}
              </Button>
            </>
          )}
        </Decision>
      );
  }
}

function useStatus(access: Access) {
  const t = useT();
  return access === 'on'
    ? t('webDashboard.journey.on', 'Remote access on')
    : access === 'unknown'
      ? t('webDashboard.journey.unknown', 'Remote access unknown')
      : t('webDashboard.journey.off', 'Remote access off');
}

export function SwitchTeam({
  source,
  target,
  access,
  state,
  cancel,
  confirm,
}: {
  source: string;
  target: string;
  access: Access;
  state: 'confirm' | 'waiting' | 'failed' | 'switching' | 'switchFailed';
  cancel: () => void;
  confirm: (stop: boolean) => void;
}) {
  const t = useT();
  const status = useStatus(access);
  const waiting = state === 'waiting' || state === 'switching';
  return (
    <Decision title={t('webDashboard.journey.switchTitle', 'Switch to {target}?', { target })}>
      <p>{t('webDashboard.journey.current', 'Current team: {source} · {status}', { source, status })}</p>
      <p>
        {access === 'unlinked'
          ? t('webDashboard.journey.drafts', 'Your drafts stay with {source}. {target} won’t get access to this Mac.', {
              source,
              target,
            })
          : t(
              'webDashboard.journey.linkDrafts',
              'Your link and drafts stay with {source}. {target} won’t get access to this Mac.',
              { source, target },
            )}
      </p>
      {state === 'waiting' && (
        <p role="status">
          {t(
            'webDashboard.journey.wait',
            'Waiting for this Mac to confirm remote access is off. You’re still in {source}.',
            { source },
          )}
        </p>
      )}
      {state === 'failed' && (
        <p role="alert">
          {t(
            'webDashboard.journey.failed',
            'This Mac didn’t confirm the change. You’re still in {source}. Check remote access before trying again.',
            { source },
          )}
        </p>
      )}
      {state === 'switchFailed' && (
        <p role="alert">
          {t('webDashboard.journey.switchFailed', 'Could not confirm the team change. Check your account.')}
        </p>
      )}
      {access === 'on' && (
        <Button disabled={waiting} variant="outline" onClick={() => confirm(true)}>
          {t('webDashboard.journey.stop', 'Turn off remote access first')}
        </Button>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={waiting} variant="ghost" onClick={cancel}>
          {t('webDashboard.journey.stay', 'Stay in {source}', { source })}
        </Button>
        <Button disabled={waiting || access === 'unknown'} variant="primary" onClick={() => confirm(false)}>
          {t('webDashboard.journey.switch', 'Switch team')}
        </Button>
      </div>
    </Decision>
  );
}

export function AccountTrigger({
  account,
  compact,
  open,
  onClick,
}: {
  account: AccountSnapshot;
  compact?: boolean;
  open: boolean;
  onClick: () => void;
}) {
  const t = useT();
  return (
    <Button
      aria-label={t('webDashboard.journey.label', 'Po account and team')}
      aria-expanded={open}
      variant="ghost"
      className="h-auto p-2"
      onClick={onClick}
    >
      <Avatar className="size-8 rounded-lg">
        <AvatarImage src="/favicon.svg" alt="" />
        <AvatarFallback>Po</AvatarFallback>
      </Avatar>
      {!compact && (
        <span className="text-left text-po-hi">
          Po
          <br />
          {account.team.name} · {t('webDashboard.inventory.local', 'This Mac')}
        </span>
      )}
    </Button>
  );
}

export function AccountMenu({
  account,
  choose,
  remote,
  settings,
}: {
  account: AccountSnapshot;
  choose: (team: TeamChoice) => void;
  remote: () => void;
  settings: () => void;
}) {
  const t = useT();
  const status = useStatus(account.access);
  return (
    <div className="flex w-72 flex-col gap-3 rounded-xl border border-po-border bg-po-panel p-4 shadow-lg">
      <p className="font-semibold text-po-hi">{account.name}</p>
      <p>{account.email}</p>
      <p>{t('webDashboard.journey.personal', 'Personal · Local only')}</p>
      <h2 className="font-medium text-po-hi">{t('webDashboard.journey.teams', 'Your teams')}</h2>
      <p className="rounded-md bg-po-tint-green p-2 text-po-green">
        {account.team.name} · {t('webDashboard.journey.active', 'Active')}
      </p>
      {account.teams
        .filter((team) => team.org !== account.team.org)
        .map((team) => (
          <Button
            key={team.org}
            variant="ghost"
            className="justify-start"
            disabled={account.access === 'unknown'}
            onClick={() => choose(team)}
          >
            {team.name}
            {team.role ? ' · ' + team.role : ''}
          </Button>
        ))}
      {account.access !== 'unknown' && (
        <p className="border-t border-po-border pt-3">
          {account.access === 'unlinked'
            ? t('webDashboard.journey.unlinked', 'This Mac is not linked')
            : t('webDashboard.journey.linked', 'This Mac linked to {team}', { team: account.team.name })}
        </p>
      )}
      <p>{status}</p>
      <Button variant="outline" onClick={remote}>
        {t('webDashboard.journey.privacy', 'Remote access & privacy')}
      </Button>
      <Button variant="ghost" onClick={settings}>
        {t('webDashboard.account.settings', 'Account settings')}
      </Button>
    </div>
  );
}

export function AccessCard({ account, open }: { account: AccountSnapshot; open: () => void }) {
  const t = useT();
  const status = useStatus(account.access);
  const enabled = account.access === 'on';
  return (
    <section className="mt-6 ml-auto flex max-w-sm flex-col gap-3 rounded-xl border border-po-border bg-po-panel p-4">
      <h2 className="font-semibold text-po-hi">
        {t('webDashboard.inventory.local', 'This Mac')} · {status}
      </h2>
      {account.access !== 'unknown' && (
        <p>
          {enabled
            ? t('webDashboard.journey.count', 'Only you via {team} · {count} selected sessions', {
                team: account.team.name,
                count: account.count,
              })
            : t('webDashboard.journey.none', 'No sessions are available through Po Cloud.')}
        </p>
      )}
      <Button variant="primary" onClick={open}>
        {enabled
          ? t('webDashboard.journey.selected', 'View selected sessions')
          : account.access === 'unlinked'
            ? t('webDashboard.journey.link', 'Link this Mac')
            : account.access === 'unknown'
              ? t('webDashboard.journey.privacy', 'Remote access & privacy')
              : t('webDashboard.journey.setupRemote', 'Set up remote access')}
      </Button>
    </section>
  );
}
